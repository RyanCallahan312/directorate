import { Option, Schema } from "effect";

import type { RequestId } from "../../../platform/platform.ts";
import type { RefusalSchema } from "../command.ts";
import {
  isDeletedTrigger,
  JobSchema,
  ReconcileTrigger,
  TriggerSchema,
} from "../job.ts";
import { HeldWorkSchema, Inputs, jobInHand } from "../protocol.ts";
import type { Committed, Context } from "../protocol.ts";
import type { RunSchema } from "../run.ts";
import { isShipRunning } from "../state.ts";
import type { ShipState } from "../state.ts";

export const JobDisposition = Schema.Union([
  Schema.Struct({ intent: Schema.Literal("Answer") }),
  Schema.Struct({
    input: Inputs.blocking,
    intent: Schema.Literal("AssessBlockers"),
  }),
  Schema.Struct({
    input: Inputs.attaching,
    intent: Schema.Literal("AttachSeal"),
  }),
  Schema.Struct({
    input: Inputs.attributing,
    intent: Schema.Literal("AttributeTurn"),
  }),
  Schema.Struct({
    input: Inputs.checkpointing,
    intent: Schema.Literal("CheckCheckpoint"),
  }),
  Schema.Struct({
    input: Inputs.classifying,
    intent: Schema.Literal("ClassifyDelivery"),
  }),
  Schema.Struct({
    input: Inputs.committing,
    intent: Schema.Literal("CommitWrite"),
  }),
  Schema.Struct({
    input: Inputs.confirming,
    intent: Schema.Literal("ConfirmAdmission"),
  }),
  Schema.Struct({
    input: Inputs.deciding,
    intent: Schema.Literal("DecideNextStep"),
  }),
  Schema.Struct({ intent: Schema.Literal("DropShip") }),
  Schema.Struct({ intent: Schema.Literal("FailUnexpectedly") }),
  Schema.Struct({ input: Inputs.linking, intent: Schema.Literal("LinkSeal") }),
  Schema.Struct({
    input: Inputs.inquiring,
    intent: Schema.Literal("ProbeOwnInput"),
  }),
  Schema.Struct({
    input: Inputs.reconciling,
    intent: Schema.Literal("ReadHostSession"),
  }),
  Schema.Struct({
    input: Inputs.proving,
    intent: Schema.Literal("ReadPriorProof"),
  }),
  Schema.Struct({
    input: Inputs.refusing,
    intent: Schema.Literal("RefuseCommand"),
  }),
  Schema.Struct({
    input: Inputs.repairing,
    intent: Schema.Literal("RepairAttach"),
  }),
  Schema.Struct({ intent: Schema.Literal("Restore") }),
  Schema.Struct({
    input: Inputs.submitting,
    intent: Schema.Literal("SubmitInput"),
  }),
  Schema.Struct({ intent: Schema.Literal("Supersede") }),
]).pipe(Schema.toTaggedUnion("intent"));

export const continueJob = <Decision extends typeof JobDisposition.Type>(
  context: Context,
  decision: Decision
) => ({ context, decision });

export const jobOf = (context: Context) =>
  jobInHand(context.work) ??
  JobSchema.make({
    inquired: false,
    kind: "internal",
    label: `ship ${context.sessionID}`,
    trigger: ReconcileTrigger.make({}),
  });

export const applyCommitted = (
  context: Context,
  write: Committed | undefined
) =>
  write && write.version > context.version
    ? {
        ...context,
        owned: write.owned,
        ship: write.ship,
        version: write.version,
      }
    : context;

export { applyCommitted as adopt };

export const restoresDue = (
  owned: boolean,
  run: typeof RunSchema.Type,
  ship: ShipState | undefined
) =>
  owned &&
  ship !== undefined &&
  isShipRunning(ship) &&
  ship.boot !== run.boot &&
  !ship.admitting;

export const deleting = (context: Context) =>
  context.inbox.some((job) => isDeletedTrigger(job.trigger));

export const restored = (context: Context) =>
  continueJob(
    { ...context, work: HeldWorkSchema.cases.Idle.make({}) },
    { intent: "Restore" }
  );

export const finished = (context: Context) =>
  continueJob(context, { intent: "Answer" });

export const refused = (context: Context, refusal: typeof RefusalSchema.Type) =>
  continueJob(context, { input: { refusal }, intent: "RefuseCommand" });

export const commit = (context: Context, write: ShipState, status?: string) =>
  deleting(context)
    ? continueJob(context, { intent: "Supersede" })
    : continueJob(context, { input: { status, write }, intent: "CommitWrite" });

export const settleWith = (context: Context, write: ShipState | undefined) =>
  write ? commit(context, write) : finished(context);

export const rested = (context: Context, write: Option.Option<Committed>) =>
  restored(applyCommitted(context, Option.getOrUndefined(write)));

export const callerCancelled = (context: Context) => {
  const { requestId, trigger } = jobOf(context);

  return (
    TriggerSchema.isAnyOf(["Command"])(trigger) &&
    requestId !== undefined &&
    context.cancelled === requestId
  );
};

export const inquiring = (context: Context) => {
  const job = jobOf(context);

  return TriggerSchema.isAnyOf(["Command"])(job.trigger) && !job.inquired;
};

export const takeInboxOrReconcile = (context: Context) => {
  const [next, ...inbox] = context.inbox;
  const hold = HeldWorkSchema.cases.Held;

  if (next) {
    return { ...context, inbox, work: hold.make({ job: next }) };
  }

  if (context.due.reconcile) {
    return {
      ...context,
      due: { reconcile: false },
      work: hold.make({
        job: JobSchema.make({
          inquired: false,
          kind: "internal",
          label: `could not recover ship in ${context.sessionID}`,
          trigger: ReconcileTrigger.make({}),
        }),
      }),
    };
  }
};

export const queue = (
  context: Context,
  incomingRequestId: RequestId,
  kind: typeof JobSchema.Type.kind,
  label: string,
  trigger: typeof TriggerSchema.Type
) => {
  const job = JobSchema.make({
    inquired: false,
    kind,
    label,
    requestId: incomingRequestId,
    trigger,
  });

  return {
    context: {
      ...context,
      accepted: incomingRequestId,
      inbox: [...context.inbox, job],
    },
  };
};

export const aborted = (context: Context) =>
  continueJob(context, { intent: "FailUnexpectedly" });

type JobPlan = ReturnType<typeof continueJob>;

type ProgressDestination<Target, Input = never> = {
  readonly context: Context;
  readonly target: Target;
} & ([Input] extends [never]
  ? Record<never, never>
  : { readonly input: Input });

type InputTransfers = {
  [Key in keyof typeof Inputs]: ProgressDestination<
    `#ship.live.progress.${Key}`,
    (typeof Inputs)[Key]["Type"]
  >;
}[keyof typeof Inputs];

type ActionTransfer =
  ProgressDestination<`#ship.live.progress.${"abandoning" | "aborting" | "answering" | "dropping" | "restore"}`>;

export type TransferJob = (plan: JobPlan) => InputTransfers | ActionTransfer;

export type JobRoutes = {
  [Intent in keyof typeof JobDisposition.cases]: (
    decision: (typeof JobDisposition.cases)[Intent]["Type"]
  ) => ReturnType<TransferJob>;
};
