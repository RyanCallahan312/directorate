import { Option } from "effect";

import {
  DecisionSchema,
  isDeletedTrigger,
  JobSchema,
  ReconcileTrigger,
  TriggerSchema,
} from "../logic.ts";
import { isActive, paused } from "../state.ts";
import {
  blockingState,
  checkpointingState,
  classifyingState,
  confirmingState,
  inquiringState,
  loadingState,
} from "./assessing.ts";
import { act } from "./command-routing.ts";
import {
  aborted,
  adopt,
  callerCancelled,
  commit,
  deleting,
  finished,
  inquiring,
  jobOf,
  rested,
  restingFor,
  restored,
} from "./job-routing.ts";
import type { ShipSetup } from "./machine.ts";
import {
  attachingState,
  attributingState,
  provingState,
  reconcilingState,
  repairingState,
} from "./reconciling.ts";

export const progressRegion = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress", {
    initial: "restore",
    states: {
      /** A job still reading gave way to the session's deletion: its caller hears that the ship is gone. */
      abandoning: {
        always: ({ context }) => restored(context),
        entry: ({ actions, context, self }, enq) => {
          enq(actions.supersede, { job: jobOf(context), self });
        },
      },
      /** A job's effect died outside its own handling: its caller hears a defect, and the ship rests. */
      aborting: {
        always: ({ context }) => restored(context),
        entry: ({ actions, context, self }, enq) => {
          enq(actions.abort, { job: jobOf(context), self });
        },
      },
      /** The job ends without a write: its caller hears success. */
      answering: {
        always: ({ context }) => restored(context),
        entry: ({ actions, context, self }, enq) => {
          enq(actions.done, { job: jobOf(context), self });
        },
      },
      /** Stores what the job decided; then the job ends, or a command goes on to act. */
      committing: {
        invoke: {
          input: ({ context, input }) => ({
            answer: !inquiring(context),
            job: jobOf(context),
            sessionID: context.sessionID,
            status: input.status,
            write: input.write,
          }),
          onDone: ({ context, event }) => {
            if (Option.isNone(event.output)) {
              return restored(context);
            }

            const current = adopt(context, event.output.value);
            const { trigger } = jobOf(current);

            return inquiring(current) &&
              TriggerSchema.isAnyOf(["Command"])(trigger)
              ? act(current, trigger.command, trigger.attachments)
              : restored(current);
          },
          onError: ({ context }) => aborted(context),
          src: "committed",
        },
        tags: ["busy"],
      },
      /** Removes the ship's record; the actor ends. */
      dropping: {
        invoke: {
          input: ({ context }) => ({
            job: jobOf(context),
            sessionID: context.sessionID,
          }),
          onDone: (_, enq) => {
            enq.raise({ type: "GONE" });
          },
          onError: (_, enq) => {
            enq.raise({ type: "GONE" });
          },
          src: "dropped",
        },
        tags: ["busy"],
      },
      /** Stores the chain with its new seal, or the ship stopped, and removes the attach in flight. */
      linking: {
        invoke: {
          input: ({ context, input }) => ({
            failure: input.failure,
            job: jobOf(context),
            sessionID: context.sessionID,
            write: input.write,
          }),
          onDone: ({ context, event }) => rested(context, event.output),
          onError: ({ context }) => aborted(context),
          src: "linked",
        },
        tags: ["busy"],
      },
      preemptible: {
        always: ({ context }) =>
          deleting(context)
            ? { target: "#ship.live.progress.abandoning" }
            : undefined,
        initial: "loading",
        states: {
          attaching: attachingState(setup),
          attributing: attributingState(setup),
          blocking: blockingState(setup),
          checkpointing: checkpointingState(setup),
          classifying: classifyingState(setup),
          confirming: confirmingState(setup),
          /** The next step, from the seal and the tree as they are now. */
          deciding: {
            invoke: {
              input: ({ context, input }) => ({
                ...input,
                job: jobOf(context),
                sessionID: context.sessionID,
              }),
              onDone: ({ actions, context, event, self }, enq) => {
                const { input, value } = event.output;

                return DecisionSchema.match(value, {
                  // Advancing a consumed turn died: an active ship stops rather than leave a turn without a next step.
                  Fault: ({ message }) =>
                    input.base && isActive(input.base)
                      ? commit(context, paused(input.base, message))
                      : finished(context),
                  None: () => restored(context),
                  // Its caller cancelled: the latch stops it here, before an intent is written or anything is sent.
                  Submit: (decision) => {
                    if (deleting(context)) {
                      return {
                        context,
                        target: "#ship.live.progress.abandoning",
                      } as const;
                    }

                    if (callerCancelled(context)) {
                      return finished(context);
                    }

                    // A render's verdict left for a plan this submission replaces is moot: its request goes on now.
                    for (const ruling of context.rulings) {
                      if (ruling.requestId) {
                        enq(actions.unrendered, {
                          requestId: ruling.requestId,
                          self,
                        });
                      }
                    }

                    return {
                      context: { ...context, rulings: [], sending: true },
                      input: {
                        id: decision.id,
                        intent: decision.intent,
                        manual: decision.manual,
                        submitted: decision.submitted,
                        text: decision.text,
                      },
                      target: "#ship.live.progress.submitting",
                    } as const;
                  },
                  Write: ({ ship, status }) => commit(context, ship, status),
                });
              },
              onError: ({ context }) => aborted(context),
              src: "decided",
            },
          },
          inquiring: inquiringState(setup),
          loading: loadingState(setup),
          proving: provingState(setup),
          reconciling: reconcilingState(setup),
          repairing: repairingState(setup),
        },
        tags: ["busy"],
      },
      /** The command is refused: its caller hears why, and nothing is written. */
      refusing: {
        always: ({ context }) => restored(context),
        entry: ({ actions, context, input, self }, enq) => {
          enq(actions.refuse, {
            job: jobOf(context),
            refusal: input.refusal,
            self,
          });
        },
      },
      /**
       * The ship waits for its next job here; each job reads the stored ship first. The inbox is taken up in order:
       * a session's deletion before anything (the rest of the inbox, and every render's verdict, are answered as
       * moot), then the verdicts renders left, then each queued job, then a reconciliation that is due.
       */
      resting: {
        always: ({ actions, context, self }, enq) => {
          // Being stopped: nothing more is taken up here; the inbox goes to the ship's next writer.
          if (context.yielding) {
            return { target: "#ship.yielded" };
          }

          const deletion = context.inbox.find((job) =>
            isDeletedTrigger(job.trigger)
          );

          if (deletion) {
            for (const job of context.inbox) {
              if (job !== deletion) {
                enq(actions.supersede, { job, self });
              }
            }

            for (const { requestId } of context.rulings) {
              if (requestId) {
                enq(actions.unrendered, { requestId, self });
              }
            }

            return {
              context: {
                ...context,
                inbox: [],
                job: deletion,
                kinds: {},
                rulings: [],
              },
              target: "#ship.live.progress.dropping",
            };
          }

          const [ruling, ...rulings] = context.rulings;

          // A render's verdict first: it is about the plan the ship runs now, and its model request waits.
          if (ruling) {
            return {
              context: { ...context, job: ruling, rulings },
              target: "#ship.live.progress.loading",
            };
          }

          const [next, ...inbox] = context.inbox;

          if (next) {
            return {
              context: { ...context, inbox, job: next },
              target: "#ship.live.progress.loading",
            };
          }

          return context.due.reconcile
            ? {
                context: {
                  ...context,
                  due: { reconcile: false },
                  job: JobSchema.make({
                    inquired: false,
                    kind: "internal",
                    label: `could not recover ship in ${context.sessionID}`,
                    trigger: ReconcileTrigger.make({}),
                  }),
                },
                target: "#ship.live.progress.loading",
              }
            : undefined;
        },
        initial: "absent",
        states: {
          absent: {},
          complete: {},
          /** Waiting for its queued input to be delivered, or active while its turn runs or its subagents finish. */
          driving: {
            initial: "active",
            states: {
              active: {
                initial: "executing",
                states: {
                  /** Its own input was delivered (or is about to be submitted), and its turn runs. */
                  executing: {},
                  /** Its turn was used up; background subagents it waits on still owe their notices. */
                  parkedForChildren: {},
                  /** An awaited subagent's notice was delivered; the turn it woke settles next. */
                  wokenByNotice: {},
                },
              },
              waiting: {},
            },
          },
          paused: {
            initial: "clear",
            states: {
              /** Nothing of the ship's is queued: resume or stop it. */
              clear: {},
              /** Its input may still be queued: never resent, and cancelled or forgotten before anything else. */
              pending: {},
            },
          },
        },
      },
      /** The ship as stored: the resting state it maps to. */
      restore: {
        choice: ({ context }) => ({ target: restingFor(context.ship) }),
        type: "choice",
      },
      /** The intent is stored, the input sent, then its admission stored, all by the submit effect. */
      submitting: {
        invoke: {
          input: ({ context, input }) => ({
            ...input,
            job: jobOf(context),
            sessionID: context.sessionID,
          }),
          onDone: ({ context, event }) =>
            rested({ ...context, sending: false }, event.output),
          onError: ({ context }) => aborted(context),
          src: "submitted",
        },
        tags: ["busy"],
      },
    },
  });
