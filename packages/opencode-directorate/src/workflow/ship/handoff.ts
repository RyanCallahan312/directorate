import { Duration, Option, Predicate, Schema } from "effect";

import { MessageIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import type { MessageId } from "../../platform/host-id.ts";
import { EpochMillis } from "../../platform/stored.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type { ShipId } from "../review/ship-link.ts";
import type { BootId } from "./run.ts";
import {
  admitting,
  appendSealToChain,
  enqueued,
  isActive,
  isShipComplete,
  isWaiting as awaitsRecordedOwnDelivery,
  paused,
  planned,
  planRendered,
  queued,
  ShipState,
  toStored,
  unqueued as pausedWithoutPendingInput,
  markShipWoken,
} from "./state.ts";

const MessageID = Schema.toType(MessageIdSchema);

const InputKindSchema = Schema.Literals(["user", "other"]);

export const isUserKind = Schema.is(InputKindSchema.pick(["user"]));

export const InboxKindSchema = Schema.Union([
  InputKindSchema,
  Schema.Struct({ child: SessionIdSchema }),
]);

export type InboxKind = typeof InboxKindSchema.Type;

export const relocated =
  "The session moved to another OpenCode location. Start a new ship there.";

export const UNCONFIRMED_PROMPT_REASON =
  "Could not confirm whether the queued Directorate ship prompt was delivered or cancelled. Check the exact inbox ID before resuming.";

export const cancelled = "The queued Directorate ship prompt was cancelled.";

const noticeCancelled =
  "The waiting subagent's completion message was cancelled.";

export const unclassified = (id: MessageId) =>
  `Could not classify delivered input ${id}; Ship yielded control. Use /directorate-ship resume when ready.`;

export const SettledSchema = Schema.Struct({
  at: EpochMillis,
  delivered: Schema.Boolean,
  id: MessageID,
});

export type Settled = typeof SettledSchema.Type;

export const RequestSchema = Schema.Struct({
  listed: Schema.Boolean,
  originFirst: Schema.Boolean,
  userTurn: Schema.Boolean,
});

export type Request = typeof RequestSchema.Type;

export const EntrySchema = Schema.Struct({
  id: MessageID,
  userTurn: Schema.Boolean,
});

export const requestFor = (
  entries: readonly (typeof EntrySchema.Type)[],
  id: MessageId,
  origin: MessageId
) => {
  const index = entries.findIndex((entry) => entry.id === id);

  return {
    listed: index !== -1,
    originFirst:
      index !== -1 &&
      entries.slice(0, index).some((entry) => entry.id === origin),
    userTurn: entries[index]?.userTurn ?? false,
  } satisfies Request;
};

export class Unproven extends Schema.TaggedClass<
  Unproven,
  { readonly brand: unique symbol }
>()("Unproven", {}) {}

export class Untraced extends Schema.TaggedClass<
  Untraced,
  { readonly brand: unique symbol }
>()("Untraced", { reason: Schema.String }) {}

export class Traced extends Schema.TaggedClass<
  Traced,
  { readonly brand: unique symbol }
>()("Traced", {
  origin: MessageID,
  reason: Schema.optional(Schema.String),
}) {}

export const ProofSchema = Schema.Union([Unproven, Untraced, Traced]).pipe(
  Schema.toTaggedUnion("_tag")
);

export type Proof = typeof ProofSchema.Type;

export const isUnproven = ProofSchema.isAnyOf(["Unproven"]);

export const isUntraced = ProofSchema.isAnyOf(["Untraced"]);

export const isTraced = ProofSchema.isAnyOf(["Traced"]);

const LOCAL_CALLBACK_GRACE = Duration.seconds(10);

const awaitingLocalCallbacks = (
  settledAt: typeof EpochMillis.Type | undefined,
  now: typeof EpochMillis.Type
) =>
  settledAt === undefined ||
  now - settledAt < Duration.toMillis(LOCAL_CALLBACK_GRACE);

export const HostSessionSchema = Schema.Struct({
  idle: Schema.Boolean,
  relocated: Schema.Boolean,
  settledAt: Schema.optional(EpochMillis),
});

export const ReconcileDecisionSchema = Schema.TaggedUnion({
  ConfirmAdmission: {},
  ProveTurn: {},
  Relocate: { write: Schema.toType(ShipState) },
  Wait: {},
});

export const assessReconciliation = (
  ship: ShipState,
  boot: BootId,
  session: typeof HostSessionSchema.Type,
  at: typeof EpochMillis.Type
) => {
  const { Relocate, Wait, ConfirmAdmission, ProveTurn } =
    ReconcileDecisionSchema.cases;

  if (session.relocated) {
    return Relocate.make({ write: paused(ship, relocated) });
  }

  if (
    !session.idle ||
    (ship.boot === boot && awaitingLocalCallbacks(session.settledAt, at))
  ) {
    return Wait.make({});
  }

  return ship.admitting ? ConfirmAdmission.make({}) : ProveTurn.make({});
};

export const reached = (
  at: typeof EpochMillis.Type,
  boundary: typeof EpochMillis.Type | undefined
) => boundary !== undefined && at >= boundary;

export const yieldsTo = (ship: ShipState) =>
  isActive(ship) ||
  (awaitsRecordedOwnDelivery(ship) && ship.inbox?.continuation === true);

export const noticeSettled = (
  ship: ShipState,
  kind: InboxKind | undefined,
  settledAt: Settled
) => {
  if (!Predicate.isObject(kind)) {
    return;
  }

  if (!reached(settledAt.at, ship.awaiting?.[kind.child])) {
    return;
  }

  if (settledAt.delivered) {
    return markShipWoken(ship, settledAt.id, kind.child, settledAt.at);
  }

  return queued(ship) ? undefined : paused(ship, noticeCancelled);
};

export const drove = (ship: ShipState, at: typeof EpochMillis.Type) =>
  reached(at, ship.inbox?.deliveredAt) ||
  (!ship.inbox && reached(at, ship.wokeAt));

export const AdmitSchema = Schema.Struct({
  attachments: Schema.Boolean,
  checkpoint: Schema.optional(MessageID),
  id: MessageID,
  manual: Schema.Boolean,
  superseded: Schema.optional(Schema.String),
  text: Schema.String,
});

export const admission = (ship: ShipState, admit: typeof AdmitSchema.Type) => {
  if (!isActive(ship)) {
    return;
  }

  const { manual } = admit;

  if (!manual && admit.superseded) {
    return { paused: paused(ship, admit.superseded) };
  }

  const waiting = enqueued(
    ship,
    { continuation: !manual, id: admit.id },
    admit.attachments
  );

  const { origin } = ship;

  const planFor = (from: MessageId) => {
    const plan = {
      id: admit.id,
      origin: from,
      rendered: false,
      text: admit.text,
    };

    return admit.checkpoint ? { ...plan, checkpoint: admit.checkpoint } : plan;
  };

  const plan = origin && planFor(origin);

  const submitted = !manual && plan ? planned(waiting, plan) : waiting;

  const intent = manual
    ? paused(submitted, "Could not send the ship prompt.")
    : admitting(submitted);

  return { intent, submitted };
};

export const unsentWith = (submitted: ShipState, message: string) =>
  pausedWithoutPendingInput(
    submitted,
    `Could not send the ship prompt: ${message}`
  );

export const refusedWith = (
  submitted: ShipState,
  message: string,
  uncertain: boolean
) =>
  uncertain
    ? paused(
        submitted,
        `Could not confirm whether OpenCode queued the ship prompt: ${message}`
      )
    : unsentWith(submitted, message);

export const sameShip = (a: ShipState | undefined, b: ShipState | undefined) =>
  a === undefined || b === undefined
    ? a === b
    : JSON.stringify(toStored(a)) === JSON.stringify(toStored(b));

export const withRendered = (
  next: ShipState,
  current: ShipState | undefined
) =>
  next.plan &&
  !next.plan.rendered &&
  current?.plan?.id === next.plan.id &&
  current.plan.rendered
    ? planRendered(next)
    : next;

export const unlinked = (seal: SealId, why: string) =>
  `Review ${seal} was sealed for this ship but did not join it: ${why} Use /directorate-ship resume to go on.`;

export const unstamped =
  "The Directorate stopped before the review recorded the ship.";

export const relinked = (
  ship: ShipState | undefined,
  seal: SealId,
  stampEvidence: Option.Option<ShipId | undefined>,
  why: string | undefined
) => {
  if (!ship || ship.chain.includes(seal)) {
    return {};
  }

  if (Option.isSome(stampEvidence) && stampEvidence.value === ship.id) {
    return { write: appendSealToChain(ship, seal) };
  }

  const reason = Option.match(stampEvidence, {
    onNone: () => "its seal is gone.",
    onSome: (recordedOwner) => {
      const stampMissingFromAnswer = recordedOwner === undefined;

      return stampMissingFromAnswer
        ? (why ?? unstamped)
        : "it names another ship.";
    },
  });

  const failure = unlinked(seal, reason);

  return isShipComplete(ship)
    ? { failure }
    : { failure, write: paused(ship, failure) };
};
