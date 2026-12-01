import { setupEffect } from "@xstate/effect";
import { Duration, Effect, Exit, Option, Schema } from "effect";

import { EpochMillis } from "../../../platform/stored.ts";
import { RefusalSchema } from "../command.ts";
import { attribution } from "../effect/attribution.ts";
import { dropped } from "../effect/drop.ts";
import { inquired } from "../effect/inquire.ts";
import { load } from "../effect/load.ts";
import { recovery } from "../effect/recovery.ts";
import {
  CommandTrigger,
  DeletedTrigger,
  EnqueuedTrigger,
  IdleTrigger,
  JobSchema,
  MovedTrigger,
  SealedTrigger,
  SettledTrigger,
  TerminalTrigger,
  TriggerFields,
} from "../job.ts";
import {
  attached,
  blocked,
  checkpointed,
  classified,
  committed,
  confirmed,
  decided,
  linked,
  probed,
  promoted,
  renderCommitted,
  repaired,
  replanned,
  ShipDesk,
  submitted,
} from "../logic.ts";
import {
  ContextSchema,
  HandoverSchema,
  HeldWorkSchema,
  RenderRequestSchema,
  Requested,
  SessionID,
  Ship,
  ShipStates,
  WATCH_INTERVAL,
  WriteNumberSchema,
} from "../protocol.ts";
import { RunSchema } from "../run.ts";
import { contextRegion } from "./context.ts";
import { queue, restoresDue, JobDisposition } from "./job-routing.ts";
import type { JobRoutes } from "./job-routing.ts";
import { progressRegion } from "./progress.ts";
import { watchRegion } from "./watch.ts";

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
  delays: { watch: () => Duration.toMillis(WATCH_INTERVAL) },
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
      SETTLED: Schema.Struct({
        ...TriggerFields.settled,
        ...Requested,
        at: Schema.toEncoded(EpochMillis),
      }),
      TERMINAL: Schema.Struct({
        ...TriggerFields.terminal,
        ...Requested,
        at: Schema.toEncoded(EpochMillis),
      }),
      YIELD: Schema.Struct({}),
      cancel: Schema.Struct(Requested),
    },
    input: Schema.Struct({
      attaching: Schema.Boolean,
      handed: HandoverSchema,
      owed: Schema.Boolean,
      owned: Schema.Boolean,
      run: RunSchema,
      sessionID: SessionID,
      ship: Schema.optional(Ship),
    }),
    internalEvents: { GONE: Schema.Struct({}) },
  },
  states: ShipStates,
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
    inbox: input.handed.inbox,
    kinds: input.handed.kinds,
    owned: input.owned,
    renders: [],
    rulings: [],
    run: input.run,
    sessionID: input.sessionID,
    ship: input.ship,
    version: WriteNumberSchema.make(0),
    work: HeldWorkSchema.cases.Idle.make({}),
    yielding: false,
  }),
  id: "ship",
  initial: "live",
  on: {
    RECONCILE: ({ context }) => ({
      context: { ...context, due: { reconcile: true } },
    }),
    cancel: ({ context, event }) => ({
      context: { ...context, cancelled: event.requestId },
    }),
  },
  states: {
    gone: { type: "final" },
    live: {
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
              at: EpochMillis.make(event.at),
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
            TerminalTrigger.make({
              at: EpochMillis.make(event.at),
              reason: event.reason,
            })
          ),
        YIELD: ({ context }) => ({ context: { ...context, yielding: true } }),
      },
      states: {
        context: contextRegion(setup),
        progress: progressRegion(setup, ({ context, decision }) =>
          JobDisposition.match(decision, {
            Answer: () => ({
              context,
              target: "#ship.live.progress.answering",
            }),
            AssessBlockers: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.blocking",
            }),
            AttachSeal: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.attaching",
            }),
            AttributeTurn: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.attributing",
            }),
            CheckCheckpoint: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.checkpointing",
            }),
            ClassifyDelivery: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.classifying",
            }),
            CommitWrite: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.committing",
            }),
            ConfirmAdmission: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.confirming",
            }),
            DecideNextStep: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.deciding",
            }),
            DropShip: () => ({
              context,
              target: "#ship.live.progress.dropping",
            }),
            FailUnexpectedly: () => ({
              context,
              target: "#ship.live.progress.aborting",
            }),
            LinkSeal: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.linking",
            }),
            ProbeOwnInput: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.inquiring",
            }),
            ReadHostSession: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.reconciling",
            }),
            ReadPriorProof: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.proving",
            }),
            RefuseCommand: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.refusing",
            }),
            RepairAttach: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.repairing",
            }),
            Restore: () => ({ context, target: "#ship.live.progress.restore" }),
            SubmitInput: ({ input }) => ({
              context,
              input,
              target: "#ship.live.progress.submitting",
            }),
            Supersede: () => ({
              context,
              target: "#ship.live.progress.abandoning",
            }),
          } satisfies JobRoutes)
        ),
        watch: watchRegion(setup),
      },
      type: "parallel",
    },
    yielded: { type: "final" },
  },
});
