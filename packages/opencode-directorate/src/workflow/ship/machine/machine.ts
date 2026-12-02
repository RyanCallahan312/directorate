import { setupEffect } from "@xstate/effect";
import { Duration, Exit, Schema } from "effect";

import { EpochMillis } from "../../../platform/stored.ts";
import { RefusalSchema } from "../command.ts";
import { ShipDesk } from "../desk.ts";
import { attachSealLogic } from "../effect/attached.ts";
import { attribution } from "../effect/attribution.ts";
import { blocked } from "../effect/blocked.ts";
import { checkpointed } from "../effect/checkpointed.ts";
import { classified } from "../effect/classified.ts";
import { committed } from "../effect/committed.ts";
import { confirmed } from "../effect/confirmed.ts";
import { decided } from "../effect/decided.ts";
import { dropped } from "../effect/drop.ts";
import { inquired } from "../effect/inquire.ts";
import { linked } from "../effect/linked.ts";
import { load } from "../effect/load.ts";
import { probed } from "../effect/probed.ts";
import { promoted } from "../effect/promoted.ts";
import { recovery } from "../effect/recovery.ts";
import { renderCommitted } from "../effect/render-committed.ts";
import { repaired } from "../effect/repaired.ts";
import { replanned } from "../effect/replanned.ts";
import { submitted } from "../effect/submitted.ts";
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
import type { Inputs } from "../protocol.ts";
import { RunSchema } from "../run.ts";
import { contextRegion } from "./context.ts";
import {
  queue as admitJob,
  restoresDue,
  JobDisposition,
} from "./job-routing.ts";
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
      ShipDesk.use((desk) => desk.unrendered(requestId)),
  },
  actors: {
    attached: attachSealLogic,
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
          admitJob(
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
          admitJob(
            context,
            event.requestId,
            "hook",
            "could not remove ship for deleted session",
            DeletedTrigger.make({})
          ),
        ENQUEUED: ({ context, event }) =>
          admitJob(
            context,
            event.requestId,
            "hook",
            "could not record ship inbox enqueue",
            EnqueuedTrigger.make({ id: event.id, kind: event.kind })
          ),
        GONE: { target: "gone" },
        IDLE: ({ context, event }) =>
          admitJob(
            context,
            event.requestId,
            "hook",
            "ship idle hook failed",
            IdleTrigger.make({ seen: event.seen })
          ),
        MOVED: ({ context, event }) =>
          admitJob(
            context,
            event.requestId,
            "hook",
            "could not pause ship after moving session",
            MovedTrigger.make({})
          ),
        SEALED: ({ context, event }) =>
          admitJob(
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
          admitJob(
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
          admitJob(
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
        progress: progressRegion(setup, ({ context, decision }) => {
          const act =
            <Target extends string>(target: Target) =>
            () => ({ context, target });

          const invoke =
            <Leaf extends keyof typeof Inputs>(leaf: Leaf) =>
            ({ input }: { input: (typeof Inputs)[Leaf]["Type"] }) => ({
              context,
              input,
              target: `#ship.live.progress.${leaf}` as const,
            });

          return JobDisposition.match(decision, {
            Answer: act("#ship.live.progress.answering"),
            AssessBlockers: invoke("blocking"),
            AttachSeal: invoke("attaching"),
            AttributeTurn: invoke("attributing"),
            CheckCheckpoint: invoke("checkpointing"),
            ClassifyDelivery: invoke("classifying"),
            CommitWrite: invoke("committing"),
            ConfirmAdmission: invoke("confirming"),
            DecideNextStep: invoke("deciding"),
            DropShip: act("#ship.live.progress.dropping"),
            FailUnexpectedly: act("#ship.live.progress.aborting"),
            LinkSeal: invoke("linking"),
            ProbeOwnInput: invoke("inquiring"),
            ReadHostSession: invoke("reconciling"),
            ReadPriorProof: invoke("proving"),
            RefuseCommand: invoke("refusing"),
            RepairAttach: invoke("repairing"),
            Restore: act("#ship.live.progress.restore"),
            SubmitInput: invoke("submitting"),
            Supersede: act("#ship.live.progress.abandoning"),
          } satisfies JobRoutes);
        }),
        watch: watchRegion(setup),
      },
      type: "parallel",
    },
    yielded: { type: "final" },
  },
});
