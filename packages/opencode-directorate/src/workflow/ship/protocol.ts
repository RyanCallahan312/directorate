import { Duration, Schema, Struct } from "effect";

import { RequestIdSchema } from "../../platform/reply-channel.ts";
import { EpochMillis } from "../../platform/stored.ts";
import { ShipIdSchema } from "../review/ship-link.ts";
import { RefusalSchema } from "./command.ts";
import { DecisionSchema, ModeSchema, Ship } from "./decision.ts";
import { HoldSchema } from "./evidence.ts";
import {
  EntrySchema,
  HostSessionSchema,
  InboxKindSchema,
  ProofSchema,
  SettledSchema,
} from "./handoff.ts";
import { JobSchema, MessageID, SessionID, TriggerFields } from "./job.ts";
import { RunSchema } from "./run.ts";
import { PlanSchema } from "./state.ts";
import { WriteNumberSchema } from "./write-number.ts";

export { Ship } from "./decision.ts";

export { MessageID, SessionID } from "./job.ts";

export { WriteNumberSchema } from "./write-number.ts";

export const WATCH_INTERVAL = Duration.seconds(30);

export const RenderRequestSchema = Schema.Struct({
  entries: Schema.Array(EntrySchema),
  requestId: RequestIdSchema,
});

export const Requested = { requestId: RequestIdSchema };

const AtFields = {
  at: EpochMillis,
  failed: Schema.optional(Schema.String),
};

export const HeldWorkSchema = Schema.TaggedUnion({
  CheckedCommand: { fromAgent: Schema.Boolean, job: JobSchema },
  Held: { job: JobSchema },
  Idle: {},
});

export const jobInHand = (work: typeof HeldWorkSchema.Type) =>
  HeldWorkSchema.isAnyOf(["Idle"])(work) ? undefined : work.job;

export const ContextSchema = Schema.Struct({
  accepted: Schema.optional(RequestIdSchema),
  attachPending: Schema.Boolean,
  cancelled: Schema.optional(RequestIdSchema),
  due: Schema.Struct({ reconcile: Schema.Boolean }),
  inbox: Schema.Array(JobSchema),
  kinds: Schema.Record(MessageID, InboxKindSchema),
  owned: Schema.Boolean,
  renders: Schema.Array(RenderRequestSchema),
  rulings: Schema.Array(JobSchema),
  run: RunSchema,
  sessionID: SessionID,
  ship: Schema.optional(Ship),
  version: WriteNumberSchema,
  work: HeldWorkSchema,
  yielding: Schema.Boolean,
});

export type Context = typeof ContextSchema.Type;

export const JobInputSchema = Schema.Struct({
  job: JobSchema,
  sessionID: SessionID,
});

const LoadedShipSchema = Schema.Struct({
  attaching: Schema.UndefinedOr(TriggerFields.sealed.seal),
  now: EpochMillis,
  owned: Schema.Boolean,
  session: Schema.UndefinedOr(
    Schema.Struct({ elsewhere: Schema.Boolean, fromAgent: Schema.Boolean })
  ),
  ship: Schema.UndefinedOr(Ship),
});

export type LoadedShip = typeof LoadedShipSchema.Type;

export const LoadOutputSchema = Schema.Option(LoadedShipSchema);

export const HandoverSchema = Schema.Struct({
  inbox: Schema.Array(JobSchema),
  kinds: Schema.Record(MessageID, InboxKindSchema),
});

export type Handover = typeof HandoverSchema.Type;

export const CommittedSchema = Schema.Struct({
  owned: Schema.Boolean,
  ship: Ship,
  version: WriteNumberSchema,
});

export type Committed = typeof CommittedSchema.Type;

export const Inputs = {
  attaching: Schema.Struct({ seal: TriggerFields.sealed.seal, write: Ship }),
  attributing: Schema.Struct({
    ...AtFields,
    fallback: Schema.optional(Ship),
    ship: Ship,
    terminal: Schema.Boolean,
    write: Schema.optional(Ship),
  }),
  blocking: Schema.Struct({ known: Ship, origin: MessageID, ship: Ship }),
  checkpointing: Schema.Struct({
    at: EpochMillis,
    id: MessageID,
    plan: Schema.toType(PlanSchema),
    ship: Ship,
  }),
  classifying: Schema.Struct({ ...SettledSchema.fields, ship: Ship }),
  committing: Schema.Struct({
    status: Schema.optional(Schema.String),
    write: Ship,
  }),
  confirming: Schema.Struct({ ...AtFields, ship: Ship }),
  deciding: Schema.Struct({
    base: Schema.optional(Ship),
    mode: Schema.toType(ModeSchema),
  }),
  inquiring: Schema.Struct({ at: EpochMillis, id: MessageID, ship: Ship }),
  linking: Schema.Struct({
    failure: Schema.optional(Schema.String),
    write: Schema.optional(Ship),
  }),
  proving: Schema.Struct({
    failed: Schema.optional(Schema.String),
    ship: Ship,
    write: Schema.optional(Ship),
  }),
  reconciling: Schema.Struct({ ...AtFields, ship: Ship }),
  refusing: Schema.Struct({ refusal: RefusalSchema }),
  repairing: Schema.Struct({
    seal: TriggerFields.sealed.seal,
    why: Schema.optional(Schema.String),
  }),
  submitting: Schema.Struct({
    id: MessageID,
    intent: Ship,
    manual: Schema.Boolean,
    submitted: Ship,
    text: Schema.String,
  }),
};

export const CommandReadingSchema = Schema.TaggedUnion({
  Act: TriggerFields.command,
  Inquire: Inputs.inquiring.fields,
  Refuse: Inputs.refusing.fields,
});

export const isCommandReading = Schema.is(CommandReadingSchema);

const jobInputWith = <Fields extends Schema.Struct.Fields>(
  schema: Schema.Struct<Fields>
) => Schema.Struct({ ...JobInputSchema.fields, ...schema.fields });

const RenderInput = { ...Requested, sessionID: SessionID };

export const InvokeInputs = {
  attached: jobInputWith(Inputs.attaching),
  attribution: jobInputWith(Inputs.attributing),
  blocked: jobInputWith(Inputs.blocking),
  checkpointed: jobInputWith(Inputs.checkpointing),
  classified: jobInputWith(Inputs.classifying),
  committed: Schema.Struct({
    ...JobInputSchema.fields,
    answer: Schema.Boolean,
    ...Inputs.committing.fields,
  }),
  confirmed: jobInputWith(Inputs.confirming),
  decided: jobInputWith(Inputs.deciding),
  dropped: JobInputSchema,
  inquired: jobInputWith(Inputs.inquiring),
  linked: jobInputWith(Inputs.linking),
  load: JobInputSchema,
  probed: jobInputWith(Inputs.reconciling),
  promoted: Schema.Struct({
    ...RenderInput,
    entries: RenderRequestSchema.fields.entries,
  }),
  recovery: jobInputWith(Inputs.proving),
  renderCommitted: Schema.Struct({
    ...RenderInput,
    base: Ship,
    render: Schema.Boolean,
    text: Schema.optional(Schema.String),
  }),
  repaired: Schema.Struct({
    ...JobInputSchema.fields,
    seal: Inputs.repairing.fields.seal,
    ship: Schema.optional(ShipIdSchema),
    why: Inputs.repairing.fields.why,
  }),
  replanned: Schema.Struct({
    ...RenderInput,
    base: Ship,
    userTurn: Schema.Boolean,
  }),
  submitted: jobInputWith(Inputs.submitting),
};

const echoRead = <Input extends Schema.Top, Value extends Schema.Top>(
  input: Input,
  value: Value
) => Schema.Struct({ input, value: Schema.Option(value) });

const ProofRead = Schema.Struct({
  proof: Schema.toType(ProofSchema),
  written: Schema.UndefinedOr(CommittedSchema),
});

const NumberedWrite = Schema.Option(CommittedSchema);

export const InvokeOutputs = {
  attached: Schema.Struct({
    failure: Schema.UndefinedOr(Schema.String),
    input: InvokeInputs.attached,
  }),
  attribution: echoRead(InvokeInputs.attribution, ProofRead),
  blocked: echoRead(InvokeInputs.blocked, Schema.UndefinedOr(HoldSchema)),
  checkpointed: echoRead(InvokeInputs.checkpointed, Schema.Boolean),
  classified: echoRead(
    InvokeInputs.classified,
    Schema.UndefinedOr(InboxKindSchema)
  ),
  committed: NumberedWrite,
  confirmed: echoRead(
    InvokeInputs.confirmed,
    Schema.Struct({
      seen: Schema.Boolean,
      superseded: Schema.UndefinedOr(Schema.String),
    })
  ),
  decided: Schema.Struct({
    input: InvokeInputs.decided,
    value: Schema.toType(DecisionSchema),
  }),
  dropped: Schema.Void,
  inquired: echoRead(InvokeInputs.inquired, Schema.Boolean),
  linked: NumberedWrite,
  load: LoadOutputSchema,
  probed: echoRead(
    InvokeInputs.probed,
    Schema.Struct({
      ...HostSessionSchema.fields,
      settledAt: Schema.UndefinedOr(EpochMillis),
    })
  ),
  promoted: echoRead(
    InvokeInputs.promoted,
    Schema.UndefinedOr(
      Schema.Struct({
        base: Ship,
        hidden: Schema.Boolean,
        promoted: Schema.Boolean,
        superseded: Schema.UndefinedOr(Schema.String),
      })
    )
  ),
  recovery: echoRead(InvokeInputs.recovery, ProofRead),
  renderCommitted: NumberedWrite,
  repaired: echoRead(
    InvokeInputs.repaired,
    Schema.Option(Schema.UndefinedOr(Schema.toType(ShipIdSchema)))
  ),
  replanned: echoRead(InvokeInputs.replanned, Schema.Boolean),
  submitted: NumberedWrite,
};

const progressInput = <Name extends keyof typeof Inputs>(name: Name) => ({
  id: `ship.live.progress.${name}` as const,
  schemas: { input: Inputs[name] },
});

export const ShipStates = {
  gone: {},
  live: {
    states: {
      context: {
        states: {
          checking: { schemas: { input: RenderRequestSchema } },
          committingRender: {
            schemas: {
              input: InvokeInputs.renderCommitted.mapFields((fields) =>
                Struct.omit(fields, ["sessionID"])
              ),
            },
          },
          idle: {},
          replanning: {
            schemas: {
              input: InvokeInputs.replanned.mapFields((fields) =>
                Struct.omit(fields, ["sessionID"])
              ),
            },
          },
        },
      },
      progress: {
        states: {
          abandoning: { id: "ship.live.progress.abandoning", schemas: {} },
          aborting: { id: "ship.live.progress.aborting", schemas: {} },
          answering: { id: "ship.live.progress.answering", schemas: {} },
          committing: progressInput("committing"),
          dropping: { id: "ship.live.progress.dropping", schemas: {} },
          linking: progressInput("linking"),
          preemptible: {
            states: {
              attaching: progressInput("attaching"),
              attributing: progressInput("attributing"),
              blocking: progressInput("blocking"),
              checkpointing: progressInput("checkpointing"),
              classifying: progressInput("classifying"),
              confirming: progressInput("confirming"),
              deciding: progressInput("deciding"),
              inquiring: progressInput("inquiring"),
              loading: { id: "ship.live.progress.loading", schemas: {} },
              proving: progressInput("proving"),
              reconciling: progressInput("reconciling"),
              repairing: progressInput("repairing"),
            },
          },
          refusing: progressInput("refusing"),
          resting: {
            states: {
              absent: {},
              complete: {},
              driving: {
                states: {
                  active: {
                    states: {
                      executing: {},
                      parkedForChildren: {},
                      wokenByNotice: {},
                    },
                  },
                  waiting: {},
                },
              },
              paused: { states: { clear: {}, pending: {} } },
            },
          },
          restore: { id: "ship.live.progress.restore", schemas: {} },
          submitting: progressInput("submitting"),
        },
      },
      watch: { states: { armed: {} } },
    },
  },
  yielded: {},
} as const;
