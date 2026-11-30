// The live Ship actor: one per ship session (`ship:<sessionID>`), fronted by the activation's Ship Office. Every event
// that starts a job (a command, a host event, the idle hook, a new seal, the session's deletion) is admitted in any
// state into the actor's inbox, which `progress` takes up in order once it rests; the deletion first. Its `live` state
// runs three orthogonal regions. `progress` serves one job at a time (a queued job, a reconciliation, a render's
// verdict, the repair of an attach a stop cut short): it reads the stored ship, gathers the host's evidence in named
// states, and adopts only what its effects wrote; a state that only reads gives way to a pending deletion. `context`
// answers the model-request hook (`renderPlan`) whenever it is asked, even while `progress` is submitting, so a host
// that assembles a request from inside an admission never waits on the admission; it writes nothing but a plan's
// render, and leaves any other finding to `progress`. `watch` re-arms its timer and marks a running ship due for
// reconciliation, making up for callbacks the host never sent; the Station's gap in the event stream does too, in any
// state.
import { setupEffect } from "@xstate/effect";
import { Effect, Exit, Option, Schema } from "effect";

import {
  attached,
  attribution,
  blocked,
  checkpointed,
  classified,
  CommandTrigger,
  committed,
  confirmed,
  decided,
  DeletedTrigger,
  dropped,
  EnqueuedTrigger,
  IdleTrigger,
  inquired,
  JobSchema,
  linked,
  load,
  MovedTrigger,
  probed,
  promoted,
  recovery,
  RefusalSchema,
  renderCommitted,
  repaired,
  replanned,
  SealedTrigger,
  SettledTrigger,
  ShipDesk,
  submitted,
  TerminalTrigger,
  TriggerFields,
} from "../logic.ts";
import {
  ContextSchema,
  HandoverSchema,
  Inputs,
  RenderRequestSchema,
  Requested,
  RunSchema,
  SessionID,
  Ship,
  WATCH_MS,
} from "../protocol.ts";
import { contextRegion } from "./context.ts";
import { queue, restoresDue } from "./job-routing.ts";
import { progressRegion } from "./progress.ts";
import { watchRegion } from "./watch.ts";

const Leaf = {};

const setup = setupEffect({
  actions: {
    abort: ({ job }) =>
      ShipDesk.use((desk) =>
        desk.finish(
          job,
          Exit.die(new Error("The ship's work failed unexpectedly."))
        )
      ),
    done: ({ job }) =>
      ShipDesk.use((desk) => desk.finish(job, Exit.succeed(true))),
    refuse: ({ job, refusal }) =>
      ShipDesk.use((desk) => desk.finish(job, Exit.fail(refusal))),
    supersede: ({ job }) => ShipDesk.use((desk) => desk.supersede(job)),
    unrendered: ({ requestId }) =>
      ShipDesk.use((desk) =>
        desk.replies.renders
          .reply(requestId, Exit.succeed(Option.none()))
          .pipe(Effect.asVoid)
      ),
  },
  actors: {
    attached,
    attribution,
    blocked,
    checkpointed,
    classified,
    committed,
    confirmed,
    decided,
    dropped,
    inquired,
    linked,
    load,
    probed,
    promoted,
    recovery,
    renderCommitted,
    repaired,
    replanned,
    submitted,
  },
  delays: { watch: () => WATCH_MS },
  schemas: {
    actions: {
      abort: { params: Schema.Struct({ job: JobSchema }) },
      done: { params: Schema.Struct({ job: JobSchema }) },
      refuse: {
        params: Schema.Struct({ job: JobSchema, refusal: RefusalSchema }),
      },
      supersede: { params: Schema.Struct({ job: JobSchema }) },
      unrendered: { params: Schema.Struct(Requested) },
    },
    context: ContextSchema,
    events: {
      COMMAND: Schema.Struct({ ...TriggerFields.command, ...Requested }),
      DELETED: Schema.Struct(Requested),
      ENQUEUED: Schema.Struct({ ...TriggerFields.enqueued, ...Requested }),
      IDLE: Schema.Struct({ ...TriggerFields.idle, ...Requested }),
      MOVED: Schema.Struct(Requested),
      RECONCILE: Schema.Struct({}),
      RENDER_PLAN: RenderRequestSchema,
      SEALED: Schema.Struct({ ...TriggerFields.sealed, ...Requested }),
      SETTLED: Schema.Struct({ ...TriggerFields.settled, ...Requested }),
      TERMINAL: Schema.Struct({ ...TriggerFields.terminal, ...Requested }),
      YIELD: Schema.Struct({}),
      cancel: Schema.Struct(Requested),
    },
    input: Schema.Struct({
      /** A stop left an attach unfinished: the restored ship repairs it first. */
      attaching: Schema.Boolean,
      /** What the ship's last writer in the process handed over: its inbox, taken up first, and the inputs' kinds. */
      handed: HandoverSchema,
      /** A job its last writer was cut off in: the restored ship reconciles from the host's record first. */
      owed: Schema.Boolean,
      owned: Schema.Boolean,
      run: RunSchema,
      sessionID: SessionID,
      ship: Schema.optional(Ship),
    }),
    internalEvents: { GONE: Schema.Struct({}) },
  },
  states: {
    gone: Leaf,
    live: {
      states: {
        context: {
          states: {
            checking: { schemas: { input: RenderRequestSchema } },
            committingRender: {
              schemas: {
                input: Schema.Struct({
                  ...Requested,
                  base: Ship,
                  render: Schema.Boolean,
                  text: Schema.optional(Schema.String),
                }),
              },
            },
            idle: Leaf,
            replanning: {
              schemas: {
                input: Schema.Struct({
                  ...Requested,
                  base: Ship,
                  userTurn: Schema.Boolean,
                }),
              },
            },
          },
        },
        progress: {
          states: {
            abandoning: Leaf,
            aborting: Leaf,
            answering: Leaf,
            attaching: { schemas: { input: Inputs.attaching } },
            attributing: { schemas: { input: Inputs.attributing } },
            blocking: { schemas: { input: Inputs.blocking } },
            checkpointing: { schemas: { input: Inputs.checkpointing } },
            classifying: { schemas: { input: Inputs.classifying } },
            committing: { schemas: { input: Inputs.committing } },
            confirming: { schemas: { input: Inputs.confirming } },
            deciding: { schemas: { input: Inputs.deciding } },
            dropping: Leaf,
            inquiring: { schemas: { input: Inputs.inquiring } },
            linking: { schemas: { input: Inputs.linking } },
            loading: Leaf,
            proving: { schemas: { input: Inputs.proving } },
            reconciling: { schemas: { input: Inputs.reconciling } },
            refusing: { schemas: { input: Inputs.refusing } },
            repairing: { schemas: { input: Inputs.repairing } },
            resting: {
              states: {
                absent: Leaf,
                complete: Leaf,
                driving: {
                  states: {
                    active: {
                      states: {
                        executing: Leaf,
                        parkedForChildren: Leaf,
                        wokenByNotice: Leaf,
                      },
                    },
                    waiting: Leaf,
                  },
                },
                paused: { states: { clear: Leaf, pending: Leaf } },
              },
            },
            restore: Leaf,
            submitting: { schemas: { input: Inputs.submitting } },
          },
        },
        watch: { states: { armed: Leaf } },
      },
    },
    yielded: Leaf,
  },
});

export type ShipSetup = typeof setup;

export const shipMachine = setup.createMachine({
  context: ({ input }) => ({
    accepted: undefined,
    attachPending: input.attaching,
    cancelled: undefined,
    due: {
      reconcile:
        input.attaching ||
        input.owed ||
        restoresDue(input.owned, input.run, input.ship),
    },
    fromAgent: false,
    inbox: input.handed.inbox,
    job: undefined,
    kinds: input.handed.kinds,
    now: 0,
    owned: input.owned,
    renders: [],
    rulings: [],
    run: input.run,
    sending: false,
    sessionID: input.sessionID,
    ship: input.ship,
    version: 0,
    yielding: false,
  }),
  id: "ship",
  initial: "live",
  on: {
    /**
     * The Station's gap: the host's event stream restarted, and whatever it missed is reconciled from the host's record
     * once `progress` rests. Heard in every state: a job in flight leaves it due, coalesced with any reconciliation
     * already due, and `resting` takes it up as soon as the job ends.
     */
    RECONCILE: ({ context }) => ({
      context: { ...context, due: { reconcile: true } },
    }),
    /** A caller stopped waiting: its job still finishes, and its answer is dropped. */
    cancel: ({ context, event }) => ({
      context: { ...context, cancelled: event.requestId },
    }),
  },
  states: {
    /** The ship was deleted, with its session or by stop or forget. */
    gone: { type: "final" },
    live: {
      // Every job-starting event is admitted in any state and queued: `resting` takes the inbox up in order.
      on: {
        COMMAND: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "command",
            "ship command failed",
            CommandTrigger.make({
              attachments: event.attachments,
              command: event.command,
            })
          ),
        DELETED: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "could not remove ship for deleted session",
            DeletedTrigger.make({})
          ),
        ENQUEUED: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "could not record ship inbox enqueue",
            EnqueuedTrigger.make({ id: event.id, kind: event.kind })
          ),
        GONE: { target: "gone" },
        IDLE: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "ship idle hook failed",
            IdleTrigger.make({ seen: event.seen })
          ),
        MOVED: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "could not pause ship after moving session",
            MovedTrigger.make({})
          ),
        SEALED: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "event",
            "could not associate seal with ship",
            SealedTrigger.make({
              recheckOf: event.recheckOf,
              scope: event.scope,
              seal: event.seal,
              ship: event.ship,
            })
          ),
        SETTLED: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "could not handle ship inbox delivery",
            SettledTrigger.make({
              at: event.at,
              delivered: event.delivered,
              id: event.id,
            })
          ),
        TERMINAL: ({ context, event }) =>
          queue(
            context,
            event.requestId,
            "hook",
            "could not settle ship session execution",
            TerminalTrigger.make({ at: event.at, reason: event.reason })
          ),
        /**
         * The ship is being stopped (a handover, an eviction, a drain): the job in hand finishes and the ship stops at
         * rest, taking up nothing more; its next writer takes up what the inbox still holds.
         */
        YIELD: ({ context }) => ({ context: { ...context, yielding: true } }),
      },
      states: {
        context: contextRegion(setup),
        progress: progressRegion(setup),
        watch: watchRegion(setup),
      },
      type: "parallel",
    },
    /** Handed over to another activation, which rehydrates the ship from storage. */
    yielded: { type: "final" },
  },
});
