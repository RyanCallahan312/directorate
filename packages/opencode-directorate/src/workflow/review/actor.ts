// The live Review actor: one per seal, the only writer of its seal and ledger in this process. A new review is captured
// in it (`capturing`) and committed before it opens; an open one serves the door one command at a time (`transacting`),
// adopts out-of-band changes to the store (`restoring`), keeps the budget's clock (`window`), freezes the Liaison's
// settings line (`settings`), and does a review's unattended work in its own busy states: the deadline filing, settling
// runs missed across a reload, and waking a stalled Liaison. A reported review lingers in `closing`, serving read-only
// views and the ship link, then ends. Every busy state's effect commits before the machine adopts anything (Invariant W).
import { setupEffect } from "@xstate/effect";
import { DateTime, Duration, Schema } from "effect";

import {
  isLaunching,
  outstandingDispatches,
} from "../../feature/dispatch/lifecycle.ts";
import { CallIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import { RequestIdSchema } from "../../platform/platform.ts";
import type { RequestId } from "../../platform/platform.ts";
import { EpochMillis } from "../../platform/stored.ts";
import { StoreVersion } from "../../records/records.ts";
import { Seal } from "../../seal/record.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";
import { ReviewDesk } from "./desk.ts";
import {
  captureLogic,
  epilogueLogic,
  fileLogic,
  freshLogic,
  OVERDUE_REASON,
  overdueAt,
  probeLogic,
  reconcileLogic,
  recoverable,
  refreshLogic,
  restoreLogic,
  settingsLogic,
  transactLogic,
  wakeLogic,
} from "./logic.ts";
import {
  AutoReportRequestSchema,
  FilingRequestSchema,
  LineAnswerSchema,
  RefreshRequestSchema,
  ReportRequestSchema,
} from "./protocol.ts";
import type { Transacted } from "./protocol.ts";
import { GRACE_MS, isDraining, isNormal } from "./window.ts";

/** How long a reported review stays live after its last command: long enough for stragglers to meet it there. */
const LINGER = Duration.toMillis(Duration.seconds(60));

/** How long it stays while subagent calls it made are still open, so a late child is stopped rather than adopted. */
const LINGER_LAUNCHING = Duration.toMillis(Duration.minutes(10));

/** How often an open review looks for unattended work it owes: runs to settle, or a stalled Liaison to wake. */
const WATCH = Duration.toMillis(Duration.seconds(30));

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

/**
 * How a review actor starts: its seal as stored and the store version it was read at, or, for a new review, none and
 * the capture it runs first (`capture`, the request its caller left the capture under); when this activation and the
 * read happened; and whether it asks nothing of the host as it comes up (`quiet`: it came up only to serve a read, or
 * in a bureau the plugin has not armed).
 */
const ReviewInputSchema = Schema.Struct({
  at: EpochMillis,
  capture: Schema.UndefinedOr(RequestIdSchema),
  id: SealIdSchema,
  loadedAt: EpochMillis,
  /** A write its previous writer queued never reached it: it reconciles as it comes up, whatever else it owes. */
  owed: Schema.Boolean,
  quiet: Schema.Boolean,
  seal: Schema.UndefinedOr(Schema.toType(Seal)),
  version: Schema.UndefinedOr(Schema.toType(StoreVersion)),
});

/**
 * What a review owes as it comes up (R5): one brought up by a command, the Station's boot, a gap, a handover or a
 * reload settles its outstanding runs from the host's record at once (an event may have been missed while no writer
 * held it), and so does one a lost write left owed. A new review, a reported one, and one brought up only to serve a
 * read owe nothing yet. The probe for a
 * stalled Liaison waits for the review's own watch (30 seconds) in every case: after a restart the host restores the
 * executions it suspended, and a probe at once would find a Liaison the host is about to resume looking stalled.
 */
const dueOnStart = (input: typeof ReviewInputSchema.Type) => {
  const { seal } = input;

  return seal === undefined ||
    input.capture !== undefined ||
    input.quiet ||
    seal.reportedAt !== undefined
    ? NOTHING_DUE
    : DueSchema.make({
        fresh: false,
        overdue: false,
        reconcile: input.owed || outstandingDispatches(seal).length > 0,
        vigil: false,
      });
};

/** A subagent call the review's Liaison made, open until the subagent tool returns: its id and the Liaison's session. */
export const LaunchOriginSchema = Schema.Struct({
  call: CallIdSchema,
  parent: SessionIdSchema,
});

/**
 * A live review: the committed seal and the store version it was read at (none only while `capturing` a new review),
 * `at` (when it was last read, or the budget boundary the clock last crossed), what its unattended work owes, the
 * command it admitted last and the one it serves, the filing or refresh in hand (`filing`, `refresh`), cancelled
 * requests, the subagent calls its Liaison made that are still open (`launches`) and the requests that took one
 * (`taken`, the last few), when this activation loaded, the Liaison's settings line once frozen (`line`), and the
 * requests waiting for it (`asking`).
 */
const ReviewContextSchema = Schema.Struct({
  accepted: Schema.UndefinedOr(RequestIdSchema),
  asking: Schema.Array(RequestIdSchema),
  at: EpochMillis,
  cancelled: Schema.Array(RequestIdSchema),
  due: DueSchema,
  filing: Schema.UndefinedOr(FilingRequestSchema),
  id: SealIdSchema,
  launches: Schema.Array(LaunchOriginSchema),
  line: Schema.UndefinedOr(Schema.String),
  loadedAt: EpochMillis,
  refresh: Schema.UndefinedOr(RefreshRequestSchema),
  seal: Schema.UndefinedOr(Schema.toType(Seal)),
  serving: Schema.UndefinedOr(RequestIdSchema),
  taken: Schema.Array(RequestIdSchema),
  version: Schema.UndefinedOr(Schema.toType(StoreVersion)),
});

type ReviewContext = typeof ReviewContextSchema.Type;

/** A review with its committed seal: every state but `capturing` holds one. */
const HeldSchema = Schema.Struct({
  ...ReviewContextSchema.fields,
  seal: Schema.toType(Seal),
  version: Schema.toType(StoreVersion),
});

type Held = typeof HeldSchema.Type;

/** Whether the review holds its committed seal: from `open` on, always; while `capturing`, not yet. */
const holds = (context: ReviewContext): context is Held =>
  context.seal !== undefined && context.version !== undefined;

/** `f` of the held review, or `none` while there is no seal yet (no state that reads it runs then). */
const ofHeld = <A>(context: ReviewContext, none: A, f: (held: Held) => A) =>
  holds(context) ? f(context) : none;

/** How many cancelled requests, and requests that took a launch origin, a review remembers. */
const CANCELLED_KEPT = 16;

/** The launches a stored seal still has in flight: its runs the subagent tool has not returned yet, by its Liaison. */
const launchesOf = (seal: Seal | undefined) => {
  const owner = seal?.ownerSession;

  return seal === undefined || owner === undefined
    ? []
    : seal.children
        .filter(isLaunching)
        .map((run) =>
          LaunchOriginSchema.make({ call: run.call, parent: owner })
        );
};

/** The context once a busy state's committed result is adopted. */
const adopt = (context: ReviewContext, done: Transacted): ReviewContext => ({
  ...context,
  at: done.at,
  seal: done.seal ?? context.seal,
  version: done.version ?? context.version,
});

const deadlineOf = (seal: Seal) =>
  EpochMillis.make(DateTime.toEpochMillis(seal.deadline));

/** Whether adopting `done` moved the budget's window, so its clock must be classified again. */
const windowMoved = (context: ReviewContext, done: Transacted) =>
  done.seal !== undefined &&
  context.seal !== undefined &&
  deadlineOf(done.seal) !== deadlineOf(context.seal);

/** Whether the review's seal, if it holds one, was reported. */
const reported = (context: ReviewContext) =>
  context.seal?.reportedAt !== undefined;

/** The window state the clock is in at `context.at`. */
const phaseState = (context: Held) => {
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

/** A request to take subagent call `call`'s origin. */
const TakeOriginSchema = Schema.Struct({
  call: CallIdSchema,
  requestId: RequestIdSchema,
});

/** The context once a TAKE_ORIGIN for `call` is heard: the origin goes, and the request that took it is remembered. */
const tookOrigin = (
  context: ReviewContext,
  { call, requestId }: typeof TakeOriginSchema.Type
): ReviewContext =>
  context.launches.some((l) => l.call === call)
    ? {
        ...context,
        launches: context.launches.filter((l) => l.call !== call),
        taken: [...context.taken, requestId].slice(-CANCELLED_KEPT),
      }
    : context;

/** The deadline's own unattended filing: it answers no one. */
const OVERDUE_FILING = AutoReportRequestSchema.make({
  abandonedBy: undefined,
  reason: OVERDUE_REASON,
  requestId: undefined,
});

/** The context once a filing command is admitted: echoed, served, and in hand for `filing`. */
const admitFiling = (
  context: ReviewContext,
  filing: typeof FilingRequestSchema.Type
): ReviewContext => ({
  ...context,
  accepted: filing.requestId ?? context.accepted,
  filing,
  serving: filing.requestId,
});

/** The context once a refresh command is admitted: echoed, served, and in hand for `refreshing`. */
const admitRefresh = (
  context: ReviewContext,
  refresh: typeof RefreshRequestSchema.Type
): ReviewContext => ({
  ...context,
  accepted: refresh.requestId,
  refresh,
  serving: refresh.requestId,
});

/** Back from a filing or a refresh: nothing of the command stays in hand. */
const served = (context: ReviewContext): ReviewContext => ({
  ...context,
  filing: undefined,
  refresh: undefined,
  serving: undefined,
});

/** The settings line's waiters, answered with no line: the caller reads its settings unfrozen. */
const unserved = (requestIds: readonly RequestId[]) => ({
  line: undefined,
  requestIds,
  served: false,
});

export const reviewMachine = setupEffect({
  actions: {
    line: (answer) => ReviewDesk.use((desk) => desk.line(answer)),
    trip: ({ requestId }) => ReviewDesk.use((desk) => desk.cancel(requestId)),
  },
  actors: {
    capture: captureLogic,
    epilogue: epilogueLogic,
    file: fileLogic,
    fresh: freshLogic,
    probe: probeLogic,
    reconcile: reconcileLogic,
    refresh: refreshLogic,
    restore: restoreLogic,
    settings: settingsLogic,
    transact: transactLogic,
    wake: wakeLogic,
  },
  delays: {
    linger: ({ context }) =>
      context.launches.length ? LINGER_LAUNCHING : LINGER,
    untilDrain: ({ context }) =>
      ofHeld(context, 0, ({ at, seal }) =>
        Math.max(0, seal.window.drainsAt - at)
      ),
    untilLock: ({ context }) =>
      ofHeld(context, 0, ({ at, seal }) => Math.max(0, deadlineOf(seal) - at)),
    untilOverdue: ({ context }) =>
      ofHeld(context, 0, ({ at, seal }) =>
        Math.max(0, deadlineOf(seal) + GRACE_MS - at)
      ),
    watch: () => WATCH,
  },
  schemas: {
    actions: {
      line: { params: LineAnswerSchema },
      trip: { params: RequestSchema },
    },
    context: ReviewContextSchema,
    events: {
      AUTO_REPORT: Schema.Struct({
        abandonedBy: Schema.UndefinedOr(SessionIdSchema),
        reason: Schema.String,
        requestId: RequestIdSchema,
      }),
      GET_SETTINGS_LINE: RequestSchema,
      LAUNCH: LaunchOriginSchema,
      RECONCILE: Schema.Struct({}),
      REFRESH: RefreshRequestSchema,
      REPORT: Schema.Struct({
        call: ReportRequestSchema.fields.call,
        prose: ReportRequestSchema.fields.prose,
        requestId: RequestIdSchema,
      }),
      STORE_CHANGED: Schema.Struct({}),
      TAKE_ORIGIN: TakeOriginSchema,
      TRANSACT: RequestSchema,
      YIELD: Schema.Struct({}),
      cancel: RequestSchema,
    },
    input: ReviewInputSchema,
    internalEvents: {
      CLOCK_SYNC: Schema.Struct({}),
      WINDOW_CHANGED: Schema.Struct({}),
    },
  },
}).createMachine({
  context: ({ input }) => ({
    accepted: undefined,
    asking: [],
    at: input.at,
    cancelled: [],
    due: dueOnStart(input),
    filing: undefined,
    id: input.id,
    launches: launchesOf(input.seal),
    line: undefined,
    loadedAt: input.loadedAt,
    refresh: undefined,
    seal: input.seal,
    serving: input.capture,
    taken: [],
    version: input.version,
  }),
  id: "review",
  initial: "restore",
  // Any state: a handover stops the review, and a cancel trips its door job's latch, which stops the job before its
  // commit and never inside it.
  on: {
    // The review's launches in flight, in every state: a reported review lingers while it has any, so a late child of
    // one is stopped rather than adopted. A take answers on `taken`, once per origin.
    LAUNCH: ({ context, event }) => ({
      context: {
        ...context,
        launches: [
          ...context.launches.filter((l) => l.call !== event.call),
          LaunchOriginSchema.make({ call: event.call, parent: event.parent }),
        ],
      },
    }),
    // Events may have been missed (an event-stream gap): runs are settled from the host's record once `work` is idle.
    RECONCILE: ({ context }) => ({
      context: { ...context, due: { ...context.due, reconcile: true } },
    }),
    TAKE_ORIGIN: ({ context, event }) => ({
      context: tookOrigin(context, event),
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
    // A new review: its capture runs here and commits its first seal and ledger before the review opens; a capture that
    // fails or is cancelled before its commit leaves nothing (its directory goes) and the actor ends.
    capturing: {
      invoke: {
        input: ({ context }) => ({
          id: context.id,
          requestId: context.serving ?? RequestIdSchema.make(""),
        }),
        onDone: ({ context, event }) => {
          const next = { ...adopt(context, event.output), serving: undefined };

          return {
            context: next,
            target: holds(next) ? "open" : "discarded",
          };
        },
        onError: { target: "discarded" },
        src: "capture",
      },
      // The settings line is frozen only while the review is open: asked before, the caller reads its settings unfrozen.
      on: {
        GET_SETTINGS_LINE: ({ actions, event, self }, enq) => {
          enq(actions.line, { ...unserved([event.requestId]), self });
        },
      },
      tags: ["busy"],
    },
    closing: {
      // The settings line went with `open`: a request still waiting for it reads its settings unfrozen.
      entry: ({ actions, context, self }, enq) => {
        if (context.asking.length) {
          enq(actions.line, { ...unserved(context.asking), self });
        }

        return { context: { ...context, asking: [], line: undefined } };
      },
      initial: "finishing",
      // The settings line went with `open`: asked now, the caller reads its settings unfrozen.
      on: {
        GET_SETTINGS_LINE: ({ actions, event, self }, enq) => {
          enq(actions.line, { ...unserved([event.requestId]), self });
        },
      },
      states: {
        filing: {
          invoke: {
            input: ({ context }) => ({
              filing: context.filing,
              id: context.id,
            }),
            onDone: ({ context, event }) => ({
              context: served(adopt(context, event.output)),
              target: "idle",
            }),
            onError: ({ context }) => ({
              context: served(context),
              target: "idle",
            }),
            src: "file",
          },
          tags: ["busy"],
        },
        // The filing's epilogue, after its caller was answered: no command runs before it is done.
        finishing: {
          invoke: {
            input: ({ context }) => ({ id: context.id, seal: context.seal }),
            onDone: { target: "idle" },
            onError: { target: "idle" },
            src: "epilogue",
          },
          tags: ["busy"],
        },
        idle: {
          after: { linger: { target: "#review.sealed" } },
          on: {
            // A reported seal: an unattended filing leaves it alone, directorate_report shows the saved report, and a
            // refresh is refused, each by its own state's door steps.
            AUTO_REPORT: ({ context, event }) => ({
              context: admitFiling(
                context,
                AutoReportRequestSchema.make({
                  abandonedBy: event.abandonedBy,
                  reason: event.reason,
                  requestId: event.requestId,
                })
              ),
              target: "filing",
            }),
            REFRESH: ({ context, event }) => ({
              context: admitRefresh(
                context,
                RefreshRequestSchema.make({
                  call: event.call,
                  requestId: event.requestId,
                })
              ),
              target: "refreshing",
            }),
            REPORT: ({ context, event }) => ({
              context: admitFiling(
                context,
                ReportRequestSchema.make({
                  call: event.call,
                  prose: event.prose,
                  requestId: event.requestId,
                })
              ),
              target: "filing",
            }),
            STORE_CHANGED: { target: "restoring" },
            // The last launch taken: the review lingers the shorter while from now.
            TAKE_ORIGIN: ({ context, event }) => ({
              context: tookOrigin(context, event),
              reenter: true,
              target: "idle",
            }),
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
        refreshing: {
          invoke: {
            input: ({ context }) => ({
              id: context.id,
              refresh: context.refresh,
            }),
            onDone: ({ context, event }) => ({
              context: served(adopt(context, event.output)),
              target: "idle",
            }),
            onError: ({ context }) => ({
              context: served(context),
              target: "idle",
            }),
            src: "refresh",
          },
          tags: ["busy"],
        },
        // An external repair may drop the report: the review is open again.
        restoring: {
          invoke: {
            input: ({ context }) => ({ id: context.id }),
            onDone: ({ context, event }) => {
              const next = adopt(context, event.output);

              return {
                context: next,
                target: reported(next) ? "idle" : "#review.open",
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
    discarded: { type: "final" },
    open: {
      states: {
        // Synced to the seal: a halted review is not woken until a resume or takeover clears it.
        hold: {
          initial: "held",
          states: {
            halted: {
              always: ({ context }) =>
                context.seal?.halted ? undefined : { target: "held" },
            },
            held: {
              always: ({ context }) =>
                context.seal?.halted ? { target: "halted" } : undefined,
            },
          },
        },
        // The Liaison's `[directorate settings]` line, frozen for as long as the review is open: the first load that
        // succeeds is kept (no line included), so mid-review edits to directorate.json never change the prompt prefix. A
        // failed load answers its requests with what failed and is tried again on the next. Requests never queue
        // behind `work`: the session prefix hook may fire from inside a wake the review itself is sending.
        settings: {
          initial: "unloaded",
          states: {
            frozen: {
              on: {
                GET_SETTINGS_LINE: ({ actions, context, event, self }, enq) => {
                  enq(actions.line, {
                    line: context.line,
                    requestIds: [event.requestId],
                    self,
                    served: true,
                  });
                },
              },
            },
            loading: {
              invoke: {
                input: ({ context }) => ({
                  id: context.id,
                  seal: context.seal,
                }),
                onDone: ({ actions, context, event, self }, enq) => {
                  enq(actions.line, {
                    line: event.output.line,
                    requestIds: context.asking,
                    self,
                    served: true,
                  });

                  return {
                    context: {
                      ...context,
                      asking: [],
                      line: event.output.frozen ? event.output.line : undefined,
                    },
                    target: event.output.frozen ? "frozen" : "unloaded",
                  };
                },
                onError: ({ actions, context, self }, enq) => {
                  enq(actions.line, { ...unserved(context.asking), self });

                  return {
                    context: { ...context, asking: [] },
                    target: "unloaded",
                  };
                },
                src: "settings",
              },
              on: {
                GET_SETTINGS_LINE: ({ context, event }) => ({
                  context: {
                    ...context,
                    asking: [...context.asking, event.requestId],
                  },
                }),
              },
            },
            unloaded: {
              on: {
                GET_SETTINGS_LINE: ({ context, event }) => ({
                  context: {
                    ...context,
                    asking: [...context.asking, event.requestId],
                  },
                  target: "loading",
                }),
              },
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
                    due: ofHeld(
                      context,
                      context.due,
                      ({ due, loadedAt, seal }) => ({
                        ...due,
                        fresh: true,
                        reconcile:
                          due.reconcile ||
                          outstandingDispatches(seal).length > 0,
                        vigil: due.vigil || recoverable(seal, loadedAt),
                      })
                    ),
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
          on: {
            CLOCK_SYNC: { target: ".classify" },
            WINDOW_CHANGED: { target: ".classify" },
          },
          states: {
            classify: {
              always: ({ context }) =>
                ofHeld(context, undefined, (held) => ({
                  target: phaseState(held),
                })),
            },
            drain: {
              after: {
                untilLock: ({ context }) => ({
                  context: {
                    ...context,
                    at: ofHeld(context, context.at, ({ seal }) =>
                      deadlineOf(seal)
                    ),
                  },
                  target: "locked",
                }),
              },
            },
            locked: {
              after: {
                untilOverdue: ({ context }) => ({
                  context: {
                    ...context,
                    at: ofHeld(context, context.at, ({ seal }) =>
                      EpochMillis.make(deadlineOf(seal) + GRACE_MS)
                    ),
                  },
                  target: "overdue",
                }),
              },
            },
            normal: {
              after: {
                untilDrain: ({ context }) => ({
                  context: {
                    ...context,
                    at: ofHeld(context, context.at, ({ seal }) =>
                      EpochMillis.make(seal.window.drainsAt)
                    ),
                  },
                  target: "drain",
                }),
              },
            },
            // Past the deadline and its grace period: the unattended filing is owed until the seal is reported. A filing
            // that failed or declined (its own clock read before the grace ended) is owed again at the next watch tick;
            // a filed review leaves `open`, and this timer with it.
            overdue: {
              after: { watch: { reenter: true, target: "overdue" } },
              entry: ({ context }) => ({
                context: { ...context, due: { ...context.due, overdue: true } },
              }),
            },
          },
        },
        work: {
          initial: "idle",
          states: {
            // The Directive: the Liaison's (REPORT) or an unattended one (AUTO_REPORT, or the deadline's own). Filed, the
            // review closes; a gate that held, a filing declined or failed, leaves it open.
            filing: {
              invoke: {
                input: ({ context }) => ({
                  filing: context.filing,
                  id: context.id,
                }),
                onDone: ({ context, event }) => {
                  const next = served(adopt(context, event.output));

                  return {
                    context: next,
                    target: reported(next) ? "#review.closing" : "idle",
                  };
                },
                onError: ({ context }) => ({
                  context: served(context),
                  target: "idle",
                }),
                src: "file",
              },
              tags: ["busy"],
            },
            // Every watch tick: the store is looked at for an out-of-band change, and the clock for a jump. Timers run
            // on a monotonic clock that stands still while the machine sleeps, so the wall clock can pass a budget
            // boundary whose timer has not fired: the phase now differing from the phase the timers assume re-arms
            // them from now (CLOCK_SYNC).
            freshening: {
              invoke: {
                input: ({ context }) => ({
                  id: context.id,
                  version: context.version,
                }),
                onDone: ({ context, event }, enq) => {
                  const { at, changed } = event.output;

                  const jumped = ofHeld(
                    context,
                    false,
                    (held) => phaseState({ ...held, at }) !== phaseState(held)
                  );

                  if (jumped) {
                    enq.raise({ type: "CLOCK_SYNC" });
                  }

                  return {
                    context: jumped ? { ...context, at } : context,
                    target: changed ? "restoring" : "idle",
                  };
                },
                onError: { target: "idle" },
                src: "fresh",
              },
              tags: ["busy"],
            },
            idle: {
              always: ({ context }) => {
                const { due, seal } = context;

                // An external repair is adopted before any unattended work acts on the seal it read.
                if (due.fresh) {
                  return {
                    context: { ...context, due: { ...due, fresh: false } },
                    target: "freshening",
                  };
                }

                if (due.overdue) {
                  return {
                    context: admitFiling(
                      { ...context, due: { ...due, overdue: false } },
                      OVERDUE_FILING
                    ),
                    target: "filing",
                  };
                }

                if (
                  due.reconcile &&
                  seal &&
                  outstandingDispatches(seal).length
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
              },
              on: {
                AUTO_REPORT: ({ context, event }) => ({
                  context: admitFiling(
                    context,
                    AutoReportRequestSchema.make({
                      abandonedBy: event.abandonedBy,
                      reason: event.reason,
                      requestId: event.requestId,
                    })
                  ),
                  target: "filing",
                }),
                REFRESH: ({ context, event }) => ({
                  context: admitRefresh(
                    context,
                    RefreshRequestSchema.make({
                      call: event.call,
                      requestId: event.requestId,
                    })
                  ),
                  target: "refreshing",
                }),
                REPORT: ({ context, event }) => ({
                  context: admitFiling(
                    context,
                    ReportRequestSchema.make({
                      call: event.call,
                      prose: event.prose,
                      requestId: event.requestId,
                    })
                  ),
                  target: "filing",
                }),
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
                input: ({ context }) => ({
                  id: context.id,
                  seal: context.seal,
                }),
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
                input: ({ context }) => ({
                  id: context.id,
                  seal: context.seal,
                }),
                onDone: ({ context, event }) => {
                  const next = adopt(context, event.output);

                  return {
                    context: next,
                    target: reported(next) ? "#review.closing" : "idle",
                  };
                },
                onError: { target: "idle" },
                src: "reconcile",
              },
              tags: ["busy"],
            },
            // directorate_refresh: the moved target re-pinned and captured again, one generation on.
            refreshing: {
              invoke: {
                input: ({ context }) => ({
                  id: context.id,
                  refresh: context.refresh,
                }),
                onDone: ({ context, event }, enq) => {
                  if (windowMoved(context, event.output)) {
                    enq.raise({ type: "WINDOW_CHANGED" });
                  }

                  return {
                    context: served(adopt(context, event.output)),
                    target: "idle",
                  };
                },
                onError: ({ context }) => ({
                  context: served(context),
                  target: "idle",
                }),
                src: "refresh",
              },
              tags: ["busy"],
            },
            restoring: {
              invoke: {
                input: ({ context }) => ({ id: context.id }),
                onDone: ({ context, event }, enq) => {
                  const next = adopt(context, event.output);

                  if (reported(next)) {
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

                  if (reported(next)) {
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
                input: ({ context }) => ({
                  id: context.id,
                  seal: context.seal,
                }),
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
      always: ({ context }) => {
        if (!holds(context)) {
          return { target: "capturing" };
        }

        return { target: reported(context) ? "closing" : "open" };
      },
    },
    sealed: { type: "final" },
    yielded: { type: "final" },
  },
});
