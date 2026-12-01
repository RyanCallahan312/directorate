import { Option } from "effect";

import { DecisionSchema, RestingShipSchema, restingShip } from "../decision.ts";
import {
  isDeletedTrigger,
  JobSchema,
  ReconcileTrigger,
  TriggerSchema,
} from "../job.ts";
import { HeldWorkSchema } from "../protocol.ts";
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
  applyCommitted,
  callerCancelled,
  commit,
  deleting,
  finished,
  inquiring,
  jobOf,
  rested,
  restored,
  continueJob,
} from "./job-routing.ts";
import type { TransferJob } from "./job-routing.ts";
import type { ShipSetup } from "./machine.ts";
import {
  attachingState,
  attributingState,
  provingState,
  reconcilingState,
  repairingState,
} from "./reconciling.ts";

export const progressRegion = (setup: ShipSetup, transfer: TransferJob) =>
  setup.createStateConfig("live.progress", {
    initial: "restore",
    states: {
      abandoning: {
        always: ({ context }) => transfer(restored(context)),
        entry: ({ actions, context, self }, enq) => {
          enq(actions.supersede, { job: jobOf(context), self });
        },
      },
      aborting: {
        always: ({ context }) => transfer(restored(context)),
        entry: ({ actions, context, self }, enq) => {
          enq(actions.abort, { job: jobOf(context), self });
        },
      },
      answering: {
        always: ({ context }) => transfer(restored(context)),
        entry: ({ actions, context, self }, enq) => {
          enq(actions.done, { job: jobOf(context), self });
        },
      },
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
              return transfer(restored(context));
            }

            const current = applyCommitted(context, event.output.value);
            const { trigger } = jobOf(current);

            return transfer(
              inquiring(current) && TriggerSchema.isAnyOf(["Command"])(trigger)
                ? act(current, trigger.command, trigger.attachments)
                : restored(current)
            );
          },
          onError: ({ context }) => transfer(aborted(context)),
          src: "committed",
        },
        tags: ["busy"],
      },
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
      linking: {
        invoke: {
          input: ({ context, input }) => ({
            failure: input.failure,
            job: jobOf(context),
            sessionID: context.sessionID,
            write: input.write,
          }),
          onDone: ({ context, event }) =>
            transfer(rested(context, event.output)),
          onError: ({ context }) => transfer(aborted(context)),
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
          attaching: attachingState(setup, transfer),
          attributing: attributingState(setup, transfer),
          blocking: blockingState(setup, transfer),
          checkpointing: checkpointingState(setup, transfer),
          classifying: classifyingState(setup, transfer),
          confirming: confirmingState(setup, transfer),
          deciding: {
            invoke: {
              input: ({ context, input }) => ({
                ...input,
                job: jobOf(context),
                sessionID: context.sessionID,
              }),
              onDone: ({ actions, context, event, self }, enq) => {
                const { input, value } = event.output;

                return transfer(
                  DecisionSchema.match(value, {
                    Fault: ({ message }) =>
                      input.base && isActive(input.base)
                        ? commit(context, paused(input.base, message))
                        : finished(context),
                    None: () => restored(context),
                    Submit: (decision) => {
                      if (deleting(context)) {
                        return continueJob(context, { intent: "Supersede" });
                      }

                      if (callerCancelled(context)) {
                        return finished(context);
                      }

                      for (const ruling of context.rulings) {
                        if (ruling.requestId) {
                          enq(actions.unrendered, {
                            requestId: ruling.requestId,
                            self,
                          });
                        }
                      }

                      return continueJob(
                        { ...context, rulings: [] },
                        {
                          input: {
                            id: decision.id,
                            intent: decision.intent,
                            manual: decision.manual,
                            submitted: decision.submitted,
                            text: decision.text,
                          },
                          intent: "SubmitInput",
                        }
                      );
                    },
                    Write: ({ ship, status }) => commit(context, ship, status),
                  })
                );
              },
              onError: ({ context }) => transfer(aborted(context)),
              src: "decided",
            },
          },
          inquiring: inquiringState(setup, transfer),
          loading: loadingState(setup, transfer),
          proving: provingState(setup, transfer),
          reconciling: reconcilingState(setup, transfer),
          repairing: repairingState(setup, transfer),
        },
        tags: ["busy"],
      },
      refusing: {
        always: ({ context }) => transfer(restored(context)),
        entry: ({ actions, context, input, self }, enq) => {
          enq(actions.refuse, {
            job: jobOf(context),
            refusal: input.refusal,
            self,
          });
        },
      },
      resting: {
        always: ({ actions, context, self }, enq) => {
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
                kinds: {},
                rulings: [],
                work: HeldWorkSchema.cases.Held.make({ job: deletion }),
              },
              target: "#ship.live.progress.dropping",
            };
          }

          const [ruling, ...rulings] = context.rulings;

          if (ruling) {
            return {
              context: {
                ...context,
                rulings,
                work: HeldWorkSchema.cases.Held.make({ job: ruling }),
              },
              target: "#ship.live.progress.loading",
            };
          }

          const [next, ...inbox] = context.inbox;

          if (next) {
            return {
              context: {
                ...context,
                inbox,
                work: HeldWorkSchema.cases.Held.make({ job: next }),
              },
              target: "#ship.live.progress.loading",
            };
          }

          return context.due.reconcile
            ? {
                context: {
                  ...context,
                  due: { reconcile: false },
                  work: HeldWorkSchema.cases.Held.make({
                    job: JobSchema.make({
                      inquired: false,
                      kind: "internal",
                      label: `could not recover ship in ${context.sessionID}`,
                      trigger: ReconcileTrigger.make({}),
                    }),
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
          driving: {
            initial: "active",
            states: {
              active: {
                initial: "executing",
                states: {
                  executing: {},
                  parkedForChildren: {},
                  wokenByNotice: {},
                },
              },
              waiting: {},
            },
          },
          paused: {
            initial: "clear",
            states: {
              clear: {},
              pending: {},
            },
          },
        },
      },
      restore: {
        choice: ({ context }) =>
          RestingShipSchema.match(restingShip(context.ship), {
            Absent: () => ({ target: "resting.absent" }),
            Complete: () => ({ target: "resting.complete" }),
            Executing: () => ({ target: "resting.driving.active.executing" }),
            ParkedForChildren: () => ({
              target: "resting.driving.active.parkedForChildren",
            }),
            PausedClear: () => ({ target: "resting.paused.clear" }),
            PausedPending: () => ({ target: "resting.paused.pending" }),
            Waiting: () => ({ target: "resting.driving.waiting" }),
            WokenByNotice: () => ({
              target: "resting.driving.active.wokenByNotice",
            }),
          }),
        type: "choice",
      },
      submitting: {
        invoke: {
          input: ({ context, input }) => ({
            ...input,
            job: jobOf(context),
            sessionID: context.sessionID,
          }),
          onDone: ({ context, event }) =>
            transfer(rested(context, event.output)),
          onError: ({ context }) => transfer(aborted(context)),
          src: "submitted",
        },
        tags: ["busy", "submitting"],
      },
    },
  });
