// Ship's prompt handoff policy: what an input's admission, promotion, delivery, and terminal evidence mean for the stored
// ship. Pure helpers only; the live Ship actor (`actor.ts`) gathers the evidence in its own states and composes these.
import { Duration, Option, Predicate, Schema } from "effect";

import { MessageIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import type { MessageId } from "../../platform/host-id.ts";
import { EpochMillis } from "../../platform/stored.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type { ShipId } from "../review/ship-link.ts";
import type { BootId } from "./run.ts";
import {
  admitting,
  attached,
  enqueued,
  isActive,
  isComplete,
  isWaiting,
  paused,
  planned,
  planRendered,
  queued,
  toStored,
  unqueued,
  woken,
} from "./state.ts";
import type { ShipState } from "./state.ts";

const MessageID = Schema.toType(MessageIdSchema);

/** What an input that is not a completion notice is to Ship: the user's, or anything else. */
const InputKindSchema = Schema.Literals(["user", "other"]);

export const isUserKind = Schema.is(InputKindSchema.pick(["user"]));

/** What an input is to Ship: the user's, a finished subagent's completion notice, or anything else. */
export const InboxKindSchema = Schema.Union([
  InputKindSchema,
  Schema.Struct({ child: SessionIdSchema }),
]);

export type InboxKind = typeof InboxKindSchema.Type;

export const relocated =
  "The session moved to another OpenCode location. Start a new ship there.";

export const unconfirmed =
  "Could not confirm whether the queued Directorate ship prompt was delivered or cancelled. Check the exact inbox ID before resuming.";

export const cancelled = "The queued Directorate ship prompt was cancelled.";

const noticeCancelled =
  "The waiting subagent's completion message was cancelled.";

/** Why the ship yields when a delivered input's kind cannot be read. */
export const unclassified = (id: MessageId) =>
  `Could not classify delivered input ${id}; Ship yielded control. Use /directorate-ship resume when ready.`;

/** An inbox item that settled: `id`, delivered or cancelled at `at`. */
export const SettledSchema = Schema.Struct({
  at: EpochMillis,
  delivered: Schema.Boolean,
  id: MessageID,
});

export type Settled = typeof SettledSchema.Type;

/** Where the plan's marker stands in the model request being assembled. */
export const RequestSchema = Schema.Struct({
  /** The marker is in the request. */
  listed: Schema.Boolean,
  /** The plan's origin comes before the marker in the request. */
  originFirst: Schema.Boolean,
  /** The marker's entry is a user turn the plan can be rendered into. */
  userTurn: Schema.Boolean,
});

export type Request = typeof RequestSchema.Type;

/** One message of a model request, as the plan's render needs it: its id, and whether it is a user turn. */
export const EntrySchema = Schema.Struct({
  id: MessageID,
  userTurn: Schema.Boolean,
});

/** Where `plan`'s marker `id`, from `origin`, stands among `entries`. */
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

// ---------- what the history proves ----------
/** Nothing yet: the input is not in the history, or no turn has settled since it. */
export class Unproven extends Schema.TaggedClass<
  Unproven,
  { readonly brand: unique symbol }
>()("Unproven", {}) {}

/** The input cannot be traced, for `reason`. */
export class Untraced extends Schema.TaggedClass<
  Untraced,
  { readonly brand: unique symbol }
>()("Untraced", { reason: Schema.String }) {}

/** The input `origin` is in the history, and its turns settled; `reason`, if any, is why the ship must stop. */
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

// ---------- policy ----------
/** How long after a turn settles this plugin instance's own callbacks for it may still be on their way. */
const CALLBACK_GRACE = Duration.seconds(10);

/** Whether a turn the host recorded as settled at `settledAt` is too recent, at `now`, to make up for callbacks missed. */
export const settling = (
  settledAt: typeof EpochMillis.Type | undefined,
  now: typeof EpochMillis.Type
) =>
  settledAt === undefined ||
  now - settledAt < Duration.toMillis(CALLBACK_GRACE);

/** The host's session record, as a reconciliation reads it: whether it moved, and whether its turn settled, and when. */
export const HostSessionSchema = Schema.Struct({
  idle: Schema.Boolean,
  relocated: Schema.Boolean,
  settledAt: Schema.optional(EpochMillis),
});

/**
 * What a reconciliation does once the host's session record is in: pause a ship whose session moved, wait out a turn
 * still running (or one this instance's own callbacks may yet settle), confirm an admission a prior write left
 * uncertain, or prove from the history what the ship's input did.
 */
export const ReconciliationSchema = Schema.Literals([
  "relocated",
  "wait",
  "confirm",
  "prove",
]);

export type Reconciliation = typeof ReconciliationSchema.Type;

/** The reconciliation for `ship`, by the instance in `boot`, at `at`, from the host's `session` record. */
export const reconciliation = (
  ship: ShipState,
  boot: BootId,
  session: typeof HostSessionSchema.Type,
  at: typeof EpochMillis.Type
) => {
  if (session.relocated) {
    return ReconciliationSchema.make("relocated");
  }

  // A turn still running, or one a restart orphaned, is the host's to finish. This instance's own callbacks for a turn
  // that only just settled, such as its idle hook, may be on their way.
  if (
    !session.idle ||
    (ship.boot === boot && settling(session.settledAt, at))
  ) {
    return ReconciliationSchema.make("wait");
  }

  return ReconciliationSchema.make(ship.admitting ? "confirm" : "prove");
};

export const isRelocation = Schema.is(ReconciliationSchema.pick(["relocated"]));

export const isWait = Schema.is(ReconciliationSchema.pick(["wait"]));

export const isConfirmation = Schema.is(ReconciliationSchema.pick(["confirm"]));

/** Whether `at` is at or past `boundary`, when there is one. */
export const reached = (
  at: typeof EpochMillis.Type,
  boundary: typeof EpochMillis.Type | undefined
) => boundary !== undefined && at >= boundary;

/** A delivered input other than the ship's own hands control back while the ship's turn runs or its continuation waits. */
export const yieldsTo = (ship: ShipState) =>
  isActive(ship) || (isWaiting(ship) && ship.inbox?.continuation === true);

/** What a settled input other than the ship's own leaves: a subagent's notice it waited on wakes it, or its cancellation stops it. */
export const noticeSettled = (
  ship: ShipState,
  kind: InboxKind | undefined,
  settledAt: Settled
) => {
  if (!Predicate.isObject(kind)) {
    return;
  }

  // An older notice may be consumed by this subscriber after the same child was relaunched.
  if (!reached(settledAt.at, ship.awaiting?.[kind.child])) {
    return;
  }

  if (settledAt.delivered) {
    return woken(ship, settledAt.id, kind.child, settledAt.at);
  }

  return queued(ship) ? undefined : paused(ship, noticeCancelled);
};

/** Whether the turn that ended at `at` is the one the ship's delivered input drove, or the one an awaited notice woke. */
export const drove = (ship: ShipState, at: typeof EpochMillis.Type) =>
  reached(at, ship.inbox?.deliveredAt) ||
  (!ship.inbox && reached(at, ship.wokeAt));

/** What submitting the next input asks for: the exact `intent` stored before sending, and `submitted` once admitted. */
export const AdmitSchema = Schema.Struct({
  attachments: Schema.Boolean,
  checkpoint: Schema.optional(MessageID),
  id: MessageID,
  manual: Schema.Boolean,
  superseded: Schema.optional(Schema.String),
  text: Schema.String,
});

/**
 * How an active ship submits its next input, a manual prompt or an automatic continuation's inert marker: its intent
 * and the ship once admitted, or the ship paused instead. An inactive ship submits nothing.
 */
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

  /** The continuation's prompt, rendered once the host promotes its marker. */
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

  // The user is here to retry, so a manual intent is already paused; an automatic one stays `admitting` so recovery can
  // confirm delivery or pause without reissuing it.
  const intent = manual
    ? paused(submitted, "Could not send the ship prompt.")
    : admitting(submitted);

  return { intent, submitted };
};

/** The ship once the host refused its input: a typed refusal precedes enqueue; a defect or interruption may not. */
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
    : unqueued(submitted, `Could not send the ship prompt: ${message}`);

/** Whether `a` and `b` are stored alike: the same record, field for field. */
export const sameShip = (a: ShipState | undefined, b: ShipState | undefined) =>
  a === undefined || b === undefined
    ? a === b
    : JSON.stringify(toStored(a)) === JSON.stringify(toStored(b));

/**
 * `next` with the render `current` (the stored record) already records: a plan rendered while `next` was being decided
 * stays rendered, so no write clobbers the render.
 */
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

/** Why a ship stops when the review sealed for it did not join its chain, for `why`. */
export const unlinked = (seal: SealId, why: string) =>
  `Review ${seal} was sealed for this ship but did not join it: ${why} Use /directorate-ship resume to go on.`;

/** Why an attach left without an answer of its own stops the ship, when the review never recorded the ship. */
export const unstamped =
  "The Directorate stopped before the review recorded the ship.";

/**
 * What an attach left unfinished comes to, as the review decided it, `stamp` (the ship id its seal names, or none when
 * the seal is gone). The seal the attach named is the single candidate: stamped for this ship, it joins the chain;
 * already in the chain, nothing changes. Anything else stops a ship that is still going, for `why` when the attach said
 * why: `write` is what to store, `failure` what to tell.
 */
export const relinked = (
  ship: ShipState | undefined,
  seal: SealId,
  stamp: Option.Option<ShipId | undefined>,
  why: string | undefined
) => {
  if (!ship || ship.chain.includes(seal)) {
    return {};
  }

  if (Option.isSome(stamp) && stamp.value === ship.id) {
    return { write: attached(ship, seal) };
  }

  const reason = Option.match(stamp, {
    onNone: () => "its seal is gone.",
    onSome: (named) =>
      named === undefined ? (why ?? unstamped) : "it names another ship.",
  });

  return isComplete(ship)
    ? { failure: unlinked(seal, reason) }
    : {
        failure: unlinked(seal, reason),
        write: paused(ship, unlinked(seal, reason)),
      };
};

/** The ship once its intent could not be stored: the input was never sent, so it cannot be queued. */
export const unsentWith = (submitted: ShipState, message: string) =>
  unqueued(submitted, `Could not send the ship prompt: ${message}`);
