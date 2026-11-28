// The live Review actor: one per seal, the only writer of its seal and ledger in this process. It serves the door one
// command at a time (`transacting`), adopts out-of-band changes to the store (`restoring`), keeps the budget's clock
// (`window`), and does a review's unattended work in its own busy states: the deadline filing, settling runs missed
// across a reload, and waking a stalled Liaison. A reported review lingers in `closing`, serving read-only views and the
// ship link, then ends. Every busy state's effect commits before the machine adopts anything (Invariant W).
import { setupEffect } from "@xstate/effect";
import { DateTime, Duration, Schema } from "effect";

import { outstandingDispatches } from "../../feature/dispatch/lifecycle.ts";
import { RequestIdSchema } from "../../platform/platform.ts";
import { StoreVersion } from "../../records/records.ts";
import { Seal } from "../../seal/record.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";
import {
  epilogueLogic,
  fileLogic,
  freshLogic,
  overdueAt,
  probeLogic,
  reconcileLogic,
  recoverable,
  restoreLogic,
  ReviewDesk,
  transactLogic,
  wakeLogic,
} from "./logic.ts";
import type { Transacted } from "./logic.ts";
import { GRACE_MS, isDraining, isNormal } from "./window.ts";

/** How long a reported review stays live after its last command: long enough for stragglers to meet it there. */
const LINGER = Duration.toMillis(Duration.seconds(60));

/** How long it stays while subagent calls it made are still open, so a late child is stopped rather than adopted. */
const LINGER_LAUNCHING = Duration.toMillis(Duration.minutes(10));

/** How often an open review looks for unattended work it owes: runs to settle, or a stalled Liaison to wake. */
export const WATCH = Duration.toMillis(Duration.seconds(30));

/**
 * What a review's unattended work owes: a look at the store for an out-of-band change, the deadline filing, settling
 * runs, and a probe for a stalled Liaison.
 */
const DueSchema = Schema.Struct({
  fresh: Schema.Boolean,
  overdue: Schema.Boolean,
  reconcile: Schema.Boolean,
  vigil: Schema.Boolean,
});

const NOTHING_DUE = DueSchema.make({
  fresh: false,
  overdue: false,
  reconcile: false,
  vigil: false,
});

/** How a review actor starts: its seal as stored, and when this activation and the read happened. */
export const ReviewInputSchema = Schema.Struct({
  at: Schema.Finite,
  id: SealIdSchema,
  lingers: Schema.Boolean,
  loadedAt: Schema.Finite,
  seal: Seal,
  version: StoreVersion,
});

/**
 * A live review: the committed seal and the store version it was read at, `at` (when it was last read, or the budget
 * boundary the clock last crossed), what its unattended work owes, the command it admitted last and the one it serves,
 * a sweep's CHECK awaiting its answer, cancelled requests, whether subagent calls are still open, and when this
 * activation loaded.
 */
const ReviewContextSchema = Schema.Struct({
  accepted: Schema.UndefinedOr(RequestIdSchema),
  at: Schema.Finite,
  cancelled: Schema.Array(RequestIdSchema),
  checking: Schema.UndefinedOr(RequestIdSchema),
  due: DueSchema,
  id: SealIdSchema,
  lingers: Schema.Boolean,
  loadedAt: Schema.Finite,
  seal: Seal,
  serving: Schema.UndefinedOr(RequestIdSchema),
  version: StoreVersion,
});

type ReviewContext = typeof ReviewContextSchema.Type;

/** How many cancelled requests a review remembers. */
const CANCELLED_KEPT = 16;

/** The context once a busy state's committed result is adopted. */
const adopt = (context: ReviewContext, done: Transacted): ReviewContext => ({
  ...context,
  at: done.at,
  lingers: done.lingers,
  seal: done.seal ?? context.seal,
  version: done.version ?? context.version,
});

const deadlineOf = (seal: Seal) => DateTime.toEpochMillis(seal.deadline);

/** Whether adopting `done` moved the budget's window, so its clock must be classified again. */
const windowMoved = (context: ReviewContext, done: Transacted) =>
  done.seal !== undefined && deadlineOf(done.seal) !== deadlineOf(context.seal);

/** The window state the clock is in at `context.at`. */
const phaseState = (context: ReviewContext) => {
  if (overdueAt(context.seal, context.at)) {
    return "overdue";
  }

  const phase = context.seal.window.phaseAt(DateTime.makeUnsafe(context.at));

  if (isNormal(phase)) {
    return "normal";
  }

  return isDraining(phase) ? "drain" : "locked";
};

const RequestSchema = Schema.Struct({ requestId: RequestIdSchema });

export const reviewMachine = setupEffect({
  actions: {
    answer: ({ requestId }) => ReviewDesk.use((desk) => desk.answer(requestId)),
    trip: ({ requestId }) => ReviewDesk.use((desk) => desk.cancel(requestId)),
  },
  actors: {
    epilogue: epilogueLogic,
    file: fileLogic,
    fresh: freshLogic,
    probe: probeLogic,
    reconcile: reconcileLogic,
    restore: restoreLogic,
    transact: transactLogic,
    wake: wakeLogic,
  },
  delays: {
    linger: ({ context }) => (context.lingers ? LINGER_LAUNCHING : LINGER),
    untilDrain: ({ context }) =>
      Math.max(0, context.seal.window.drainsAt - context.at),
    untilLock: ({ context }) =>
      Math.max(0, deadlineOf(context.seal) - context.at),
    untilOverdue: ({ context }) =>
      Math.max(0, deadlineOf(context.seal) + GRACE_MS - context.at),
    watch: () => WATCH,
  },
  schemas: {
    actions: {
      answer: { params: RequestSchema },
      trip: { params: RequestSchema },
    },
    context: ReviewContextSchema,
    events: {
      CHECK: Schema.Struct({ at: Schema.Finite, requestId: RequestIdSchema }),
      RECONCILE: Schema.Struct({}),
      STORE_CHANGED: Schema.Struct({}),
      TRANSACT: RequestSchema,
      YIELD: Schema.Struct({}),
      cancel: RequestSchema,
    },
    input: ReviewInputSchema,
    internalEvents: { WINDOW_CHANGED: Schema.Struct({}) },
  },
}).createMachine({
  context: ({ input }) => ({
    accepted: undefined,
    at: input.at,
    cancelled: [],
    checking: undefined,
    due: NOTHING_DUE,
    id: input.id,
    lingers: input.lingers,
    loadedAt: input.loadedAt,
    seal: input.seal,
    serving: undefined,
    version: input.version,
  }),
  id: "review",
  initial: "restore",
  // Any state: a handover stops the review, and a cancel trips its door job's latch, which stops the job before its
  // commit and never inside it.
  on: {
    // Events may have been missed (an event-stream gap): runs are settled from the host's record once `work` is idle.
    RECONCILE: ({ context }) => ({
      context: { ...context, due: { ...context.due, reconcile: true } },
    }),
    YIELD: { target: ".yielded" },
    cancel: ({ actions, context, event, self }, enq) => {
      enq(actions.trip, { requestId: event.requestId, self });

      return {
        context: {
          ...context,
          cancelled: [...context.cancelled, event.requestId].slice(
            -CANCELLED_KEPT
          ),
        },
      };
    },
  },
  states: {
    closing: {
      initial: "finishing",
      states: {
        // The filing's epilogue, after its caller was answered: no command runs before it is done.
        finishing: {
          invoke: {
            input: ({ context }) => ({ seal: context.seal }),
            onDone: { target: "idle" },
            onError: { target: "idle" },
            src: "epilogue",
          },
          tags: ["busy"],
        },
        idle: {
          after: { linger: { target: "#review.sealed" } },
          always: ({ actions, context, self }, enq) => {
            if (context.checking === undefined) {
              return;
            }

            enq(actions.answer, { requestId: context.checking, self });

            return { context: { ...context, checking: undefined } };
          },
          on: {
            CHECK: ({ actions, context, event, self }, enq) => {
              enq(actions.answer, { requestId: event.requestId, self });

              return { context: { ...context, accepted: event.requestId } };
            },
            STORE_CHANGED: { target: "restoring" },
            TRANSACT: ({ context, event }) => ({
              context: {
                ...context,
                accepted: event.requestId,
                serving: event.requestId,
              },
              target: "transacting",
            }),
          },
        },
        // An external repair may drop the report: the review is open again.
        restoring: {
          invoke: {
            input: ({ context }) => ({ id: context.id }),
            onDone: ({ context, event }) => {
              const next = adopt(context, event.output);

              return {
                context: next,
                target: next.seal.reportedAt ? "idle" : "#review.open",
              };
            },
            onError: { target: "idle" },
            src: "restore",
          },
          tags: ["busy"],
        },
        transacting: {
          invoke: {
            input: ({ context }) => ({
              id: context.id,
              requestId: context.serving ?? RequestIdSchema.make(""),
            }),
            onDone: ({ context, event }) => ({
              context: { ...adopt(context, event.output), serving: undefined },
              target: "idle",
            }),
            onError: ({ context }) => ({
              context: { ...context, serving: undefined },
              target: "idle",
            }),
            src: "transact",
          },
          tags: ["busy"],
        },
      },
    },
    open: {
      states: {
        // Synced to the seal: a halted review is not woken until a resume or takeover clears it.
        hold: {
          initial: "held",
          states: {
            halted: {
              always: ({ context }) =>
                context.seal.halted ? undefined : { target: "held" },
            },
            held: {
              always: ({ context }) =>
                context.seal.halted ? { target: "halted" } : undefined,
            },
          },
        },
        // Its own watch: every 30 seconds, runs ended while no event said so are settled from the host's records, and a
        // review sealed before this activation loaded is checked for a stalled Liaison (once `work` is idle).
        watch: {
          initial: "armed",
          states: {
            armed: {
              after: {
                watch: ({ context }) => ({
                  context: {
                    ...context,
                    due: {
                      ...context.due,
                      fresh: true,
                      reconcile:
                        context.due.reconcile ||
                        outstandingDispatches(context.seal).length > 0,
                      vigil:
                        context.due.vigil ||
                        recoverable(context.seal, context.loadedAt),
                    },
                  },
                  reenter: true,
                  target: "armed",
                }),
              },
            },
          },
        },
        // The budget's clock: each boundary is a timer from the last read; a moved deadline classifies it again.
        window: {
          initial: "classify",
          on: { WINDOW_CHANGED: { target: ".classify" } },
          states: {
            classify: {
              always: ({ context }) => ({ target: phaseState(context) }),
            },
            drain: {
              after: {
                untilLock: ({ context }) => ({
                  context: { ...context, at: deadlineOf(context.seal) },
                  target: "locked",
                }),
              },
            },
            locked: {
              after: {
                untilOverdue: ({ context }) => ({
                  context: {
                    ...context,
                    at: deadlineOf(context.seal) + GRACE_MS,
                  },
                  target: "overdue",
                }),
              },
            },
            normal: {
              after: {
                untilDrain: ({ context }) => ({
                  context: { ...context, at: context.seal.window.drainsAt },
                  target: "drain",
                }),
              },
            },
            // Past the deadline and its grace period: the unattended filing is owed.
            overdue: {
              entry: ({ context }) => ({
                context: { ...context, due: { ...context.due, overdue: true } },
              }),
            },
          },
        },
        work: {
          initial: "idle",
          states: {
            filing: {
              invoke: {
                input: ({ context }) => ({ id: context.id }),
                onDone: ({ context, event }) => {
                  const next = adopt(context, event.output);

                  return {
                    context: next,
                    target: next.seal.reportedAt ? "#review.closing" : "idle",
                  };
                },
                onError: { target: "idle" },
                src: "file",
              },
              tags: ["busy"],
            },
            freshening: {
              invoke: {
                input: ({ context }) => ({
                  id: context.id,
                  version: context.version,
                }),
                onDone: ({ event }) => ({
                  target: event.output ? "restoring" : "idle",
                }),
                onError: { target: "idle" },
                src: "fresh",
              },
              tags: ["busy"],
            },
            idle: {
              always: ({ actions, context, self }, enq) => {
                const { due } = context;

                // An external repair is adopted before any unattended work acts on the seal it read.
                if (due.fresh) {
                  return {
                    context: { ...context, due: { ...due, fresh: false } },
                    target: "freshening",
                  };
                }

                if (due.overdue) {
                  return {
                    context: { ...context, due: { ...due, overdue: false } },
                    target: "filing",
                  };
                }

                if (
                  due.reconcile &&
                  outstandingDispatches(context.seal).length
                ) {
                  return {
                    context: { ...context, due: { ...due, reconcile: false } },
                    target: "reconciling",
                  };
                }

                if (due.reconcile) {
                  return {
                    context: { ...context, due: { ...due, reconcile: false } },
                  };
                }

                if (due.vigil) {
                  return {
                    context: { ...context, due: { ...due, vigil: false } },
                    target: "probing",
                  };
                }

                if (context.checking === undefined) {
                  return;
                }

                enq(actions.answer, { requestId: context.checking, self });

                return { context: { ...context, checking: undefined } };
              },
              on: {
                // A sweep's look at the review: whatever unattended work it owes now runs, then the sweep hears back.
                CHECK: ({ context, event }) => {
                  const { seal } = context;
                  const overdue = overdueAt(seal, event.at);

                  return {
                    context: {
                      ...context,
                      accepted: event.requestId,
                      checking: event.requestId,
                      due: {
                        fresh: context.due.fresh,
                        overdue: context.due.overdue || overdue,
                        reconcile:
                          context.due.reconcile ||
                          (!overdue && outstandingDispatches(seal).length > 0),
                        vigil:
                          context.due.vigil ||
                          (!overdue && recoverable(seal, context.loadedAt)),
                      },
                    },
                  };
                },
                STORE_CHANGED: { target: "restoring" },
                TRANSACT: ({ context, event }) => ({
                  context: {
                    ...context,
                    accepted: event.requestId,
                    serving: event.requestId,
                  },
                  target: "transacting",
                }),
              },
            },
            probing: {
              invoke: {
                input: ({ context }) => ({ seal: context.seal }),
                onDone: ({ event }) => ({
                  target: event.output ? "waking" : "idle",
                }),
                onError: { target: "idle" },
                src: "probe",
              },
              tags: ["busy"],
            },
            reconciling: {
              invoke: {
                input: ({ context }) => ({ seal: context.seal }),
                onDone: ({ context, event }) => {
                  const next = adopt(context, event.output);

                  return {
                    context: next,
                    target: next.seal.reportedAt ? "#review.closing" : "idle",
                  };
                },
                onError: { target: "idle" },
                src: "reconcile",
              },
              tags: ["busy"],
            },
            restoring: {
              invoke: {
                input: ({ context }) => ({ id: context.id }),
                onDone: ({ context, event }, enq) => {
                  const next = adopt(context, event.output);

                  if (next.seal.reportedAt) {
                    return { context: next, target: "#review.closing" };
                  }

                  enq.raise({ type: "WINDOW_CHANGED" });

                  return { context: next, target: "idle" };
                },
                onError: { target: "idle" },
                src: "restore",
              },
              tags: ["busy"],
            },
            transacting: {
              invoke: {
                input: ({ context }) => ({
                  id: context.id,
                  requestId: context.serving ?? RequestIdSchema.make(""),
                }),
                onDone: ({ context, event }, enq) => {
                  const next = {
                    ...adopt(context, event.output),
                    serving: undefined,
                  };

                  if (next.seal.reportedAt) {
                    return { context: next, target: "#review.closing" };
                  }

                  if (windowMoved(context, event.output)) {
                    enq.raise({ type: "WINDOW_CHANGED" });
                  }

                  return { context: next, target: "idle" };
                },
                onError: ({ context }) => ({
                  context: { ...context, serving: undefined },
                  target: "idle",
                }),
                src: "transact",
              },
              tags: ["busy"],
            },
            // The recovery wake runs uninterruptibly under the door once loaded: its intent and outcome are on disk.
            waking: {
              invoke: {
                input: ({ context }) => ({ seal: context.seal }),
                onDone: ({ context, event }) => ({
                  context: adopt(context, event.output),
                  target: "idle",
                }),
                onError: { target: "idle" },
                src: "wake",
              },
              tags: ["busy"],
            },
          },
        },
      },
      type: "parallel",
    },
    restore: {
      always: ({ context }) => ({
        target: context.seal.reportedAt ? "closing" : "open",
      }),
    },
    sealed: { type: "final" },
    yielded: { type: "final" },
  },
});
