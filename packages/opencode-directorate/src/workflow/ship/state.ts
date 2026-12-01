import { Effect, Option, Schema, SchemaGetter } from "effect";

import { MessageIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import type { MessageId, SessionId } from "../../platform/host-id.ts";
import {
  Count,
  EpochMillis,
  failInvalidSchemaValue,
  sortedFields,
} from "../../platform/stored.ts";
import { asSealId, SealIdSchema } from "../../seal/seal-id.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { ShipIdSchema } from "../review/ship-link.ts";
import { BootIdSchema, RunSchema } from "./run.ts";
import type { BootId } from "./run.ts";

export class ReviewStep extends Schema.TaggedClass<
  ReviewStep,
  { readonly brand: unique symbol }
>()("Review", {}) {}

export class FinishStep extends Schema.TaggedClass<
  FinishStep,
  { readonly brand: unique symbol }
>()("Finish", {}) {}

export class ResumeStep extends Schema.TaggedClass<
  ResumeStep,
  { readonly brand: unique symbol }
>()("Resume", { seal: SealIdSchema }) {}

export class FixStep extends Schema.TaggedClass<
  FixStep,
  { readonly brand: unique symbol }
>()("Fix", { seal: SealIdSchema }) {}

export class RecheckStep extends Schema.TaggedClass<
  RecheckStep,
  { readonly brand: unique symbol }
>()("Recheck", { fingerprint: Schema.String, seal: SealIdSchema }) {}

export const StepSchema = Schema.Union([
  ReviewStep,
  FinishStep,
  ResumeStep,
  FixStep,
  RecheckStep,
]).pipe(Schema.toTaggedUnion("_tag"));

export type Step = typeof StepSchema.Type;

const STORED_STEP_SPELLING =
  /^(?:(?<review>review)|(?<finish>finish)|resume:(?<resume>.*)|fix:(?<fix>.*)|recheck:(?<recheck>[^:]*):(?<fingerprint>.*))$/su;

const parseStoredStep = (text: string) => {
  const groups = STORED_STEP_SPELLING.exec(text)?.groups ?? {};
  const { review, finish, resume, fix, recheck, fingerprint } = groups;

  if (review !== undefined) {
    return Option.some(ReviewStep.make({}));
  }

  if (finish !== undefined) {
    return Option.some(FinishStep.make({}));
  }

  if (resume !== undefined) {
    return Option.map(asSealId(resume), (seal) => ResumeStep.make({ seal }));
  }

  if (fix !== undefined) {
    return Option.map(asSealId(fix), (seal) => FixStep.make({ seal }));
  }

  return recheck !== undefined && fingerprint !== undefined
    ? Option.map(asSealId(recheck), (seal) =>
        RecheckStep.make({ fingerprint, seal })
      )
    : Option.none();
};

const spellStoredStep = (step: Step) =>
  StepSchema.match(step, {
    Finish: () => "finish",
    Fix: ({ seal }) => `fix:${seal}`,
    Recheck: ({ fingerprint, seal }) => `recheck:${seal}:${fingerprint}`,
    Resume: ({ seal }) => `resume:${seal}`,
    Review: () => "review",
  });

export const StepFromStored = Schema.String.pipe(
  Schema.decodeTo(Schema.toType(StepSchema), {
    decode: SchemaGetter.transformEffect<Step, string>((text, options) => {
      const step = Option.getOrUndefined<Step>(parseStoredStep(text));

      return step
        ? Effect.succeed(step)
        : failInvalidSchemaValue(text, options, "not a ship step");
    }),
    encode: SchemaGetter.transform(spellStoredStep),
  })
);

const isReview = StepSchema.isAnyOf(["Review"]);
const isFinish = StepSchema.isAnyOf(["Finish"]);
const isRecheck = StepSchema.isAnyOf(["Recheck"]);

export const isReviewStep = (step: Step | undefined) =>
  step !== undefined && isReview(step);

export const isFinishStep = (step: Step | undefined) =>
  step !== undefined && isFinish(step);

export const rechecks = (step: Step | undefined, seal: SealId) =>
  step !== undefined && isRecheck(step) && step.seal === seal;

export const PlanSchema = Schema.Struct({
  checkpoint: Schema.optionalKey(MessageIdSchema),
  id: MessageIdSchema,
  origin: MessageIdSchema,
  rendered: Schema.Boolean,
  text: Schema.String,
});

export type Plan = typeof PlanSchema.Type;

const ShipInboxInputSchema = Schema.Struct({
  continuation: Schema.optionalKey(Schema.Boolean),
  deliveredAt: Schema.optionalKey(EpochMillis),
  id: MessageIdSchema,
});

export const ShipFieldsSchema = Schema.Struct({
  admitting: Schema.optionalKey(Schema.Boolean),
  awaiting: Schema.optionalKey(Schema.Record(SessionIdSchema, EpochMillis)),
  boot: BootIdSchema,
  chain: Schema.Array(SealIdSchema),
  id: ShipIdSchema,
  inbox: Schema.optionalKey(ShipInboxInputSchema),
  lastHostFailure: Schema.optionalKey(Schema.String),
  location: Schema.String,
  needsAttachments: Schema.optionalKey(Schema.Boolean),
  notices: Schema.optionalKey(Schema.Record(MessageIdSchema, SessionIdSchema)),
  origin: Schema.optionalKey(MessageIdSchema),
  pid: Schema.Finite,
  plan: Schema.optionalKey(PlanSchema),
  reason: Schema.String,
  recovery: Schema.optionalKey(Schema.String),
  request: Schema.String,
  reviewsAtResume: Count,
  rounds: Count,
  startedAt: EpochMillis,
  step: Schema.optional(StepFromStored),
  wokeAt: Schema.optionalKey(EpochMillis),
});

export type ShipFields = typeof ShipFieldsSchema.Type;

const ShipStatus = Schema.Literals(["waiting", "active", "paused", "complete"]);

export class ShipState extends Schema.Class<
  ShipState,
  { readonly brand: unique symbol }
>("directorate/ShipState")(
  sortedFields({ ...ShipFieldsSchema.fields, status: ShipStatus })
) {}

const isRunStatus = Schema.is(ShipStatus.pick(["waiting", "active"]));
const isWaitingStatus = Schema.is(ShipStatus.pick(["waiting"]));
const isActiveStatus = Schema.is(ShipStatus.pick(["active"]));
const PausedStatusSchema = ShipStatus.pick(["paused"]);
const isPausedStatus = Schema.is(PausedStatusSchema);
const isCompleteStatus = Schema.is(ShipStatus.pick(["complete"]));

type PausedShip = ShipState &
  Readonly<Record<"status", typeof PausedStatusSchema.Type>>;

export const isShipRunning = (ship: ShipState) => isRunStatus(ship.status);
export const isWaiting = (state: ShipState) => isWaitingStatus(state.status);
export const isActive = (state: ShipState) => isActiveStatus(state.status);

export const isPaused = (state: ShipState): state is PausedShip =>
  isPausedStatus(state.status);

export const isShipComplete = (state: ShipState) =>
  isCompleteStatus(state.status);

const encodeStored = Schema.encodeSync(ShipState);

export const toStored = (state: ShipState) => {
  const { step, ...rest } = encodeStored(state);

  return step === undefined ? rest : { ...rest, step };
};

export const queued = (state: ShipFields) =>
  state.inbox?.deliveredAt === undefined ? state.inbox?.id : undefined;

export const appendSealToChain = (state: ShipState, seal: SealId) =>
  ShipState.make({ ...state, chain: [...state.chain, seal] });

export const observed = (
  state: ShipState,
  chain: readonly SealId[],
  fromManualCommand: boolean
) =>
  ShipState.make({
    ...state,
    chain,
    reviewsAtResume: fromManualCommand ? chain.length : state.reviewsAtResume,
  });

export const rewound = (state: ShipState) =>
  ShipState.make({
    ...state,
    rounds: Math.max(0, state.rounds - 1),
    step: undefined,
  });

export const planned = (state: ShipState, plan: Plan) =>
  ShipState.make({ ...state, plan });

export const planRendered = (state: ShipState) =>
  state.plan
    ? ShipState.make({ ...state, plan: { ...state.plan, rendered: true } })
    : state;

export const admitting = (state: ShipState) =>
  ShipState.make({ ...state, admitting: true });

export const admitted = (state: ShipState) => {
  const { admitting: _admitting, ...resolved } = state;

  return ShipState.make(resolved);
};

export const claimed = (state: ShipState, boot: BootId, pid: number) =>
  ShipState.make({ ...state, boot, pid });

export const traced = (state: ShipState, origin: MessageId) =>
  ShipState.make({ ...state, needsAttachments: false, origin });

export const awaited = (
  ship: ShipState,
  seen: Readonly<Record<SessionId, typeof EpochMillis.Type>>
) => ShipState.make({ ...ship, awaiting: { ...ship.awaiting, ...seen } });

export const noticeQueued = (
  ship: ShipState,
  id: MessageId,
  child: SessionId
) => ShipState.make({ ...ship, notices: { ...ship.notices, [id]: child } });

export const markShipWoken = (
  state: ShipState,
  noticeId: MessageId,
  child: SessionId,
  deliveredAt: typeof EpochMillis.Type
) => {
  const { [noticeId]: _notice, ...notices } = state.notices ?? {};
  const { [child]: _seen, ...awaiting } = state.awaiting ?? {};

  return ShipState.make({ ...state, awaiting, notices, wokeAt: deliveredAt });
};

export const hostFailed = (state: ShipState, reason: string) =>
  ShipState.make({ ...state, lastHostFailure: reason });

export const unplanned = (state: ShipState) => {
  const { plan: _plan, ...rest } = state;

  return ShipState.make({ ...rest, step: undefined });
};

export const consumed = (state: ShipState) => {
  const { inbox: _inbox, plan: _plan, wokeAt: _wokeAt, ...rest } = state;

  return ShipState.make(rest);
};

export const clearTurnState = (state: ShipState) => {
  const {
    admitting: _admitting,
    awaiting: _awaiting,
    inbox: _inbox,
    lastHostFailure: _lastHostFailure,
    notices: _notices,
    plan: _plan,
    wokeAt: _wokeAt,
    ...rest
  } = state;

  return ShipState.make(rest);
};

export const paused = (ship: ShipFields, reason: string) => {
  const {
    admitting: _admitting,
    awaiting: _awaiting,
    notices: _notices,
    plan: _plan,
    wokeAt: _wokeAt,
    ...rest
  } = ship;

  return ShipState.make({ ...rest, reason, status: "paused" });
};

export const unqueued = (ship: ShipFields, reason: string) => {
  const { inbox: _inbox, lastHostFailure: _lastHostFailure, ...rest } = ship;

  return paused(rest, reason);
};

export const enqueued = (
  state: ShipState,
  inbox: typeof ShipInboxInputSchema.Type,
  needsAttachments: boolean
) =>
  ShipState.make({
    ...clearTurnState(state),
    inbox,
    needsAttachments,
    status: "waiting",
  });

export const delivered = (
  state: ShipState,
  id: MessageId,
  deliveredAt: typeof EpochMillis.Type
) => {
  const { lastHostFailure: _lastHostFailure, ...rest } = state;

  return ShipState.make({
    ...rest,
    inbox: ShipInboxInputSchema.make({ deliveredAt, id }),
    needsAttachments: false,
    origin: id,
    status: isWaiting(state) ? "active" : state.status,
  });
};

const StartSchema = Schema.Struct({
  ...RunSchema.fields,
  id: ShipIdSchema,
  request: Schema.String,
  startedAt: EpochMillis,
  step: StepSchema,
});

export const startShip = (start: typeof StartSchema.Type) =>
  ShipState.make({
    ...start,
    chain: [],
    reason: "Waiting for the initial Directorate review.",
    reviewsAtResume: 0,
    rounds: 0,
    status: "active",
  });

export const resumed = (ship: PausedShip, run: typeof RunSchema.Type) => {
  const { recovery: _recovery, ...rest } = ship;

  return ShipState.make({
    ...rest,
    ...run,
    needsAttachments: false,
    reviewsAtResume: ship.chain.length,
    rounds: 0,
    status: "active",
    step: undefined,
  });
};

export const proceeding = (ship: ShipFields, reason: string, step: Step) =>
  ShipState.make({
    ...ship,
    reason,
    rounds: ship.rounds + 1,
    status: "active",
    step,
  });

export const stopped = (ship: ShipFields, reason: string, recovery: string) =>
  ShipState.make({
    ...ship,
    reason,
    recovery,
    status: "paused",
    step: undefined,
  });

export const completed = (ship: ShipFields, reason: string) =>
  ShipState.make({ ...ship, reason, status: "complete", step: undefined });

export { appendSealToChain as attached, clearTurnState as settled };

export { isShipComplete as isComplete, isShipRunning as isRunning };

export { markShipWoken as woken, startShip as started };
