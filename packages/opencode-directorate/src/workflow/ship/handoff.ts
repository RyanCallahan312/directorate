// Ship's prompt handoff: what an input's intent, admission, promotion, delivery, rendering, and terminal evidence mean
// for the stored ship. The machine is pure and holds nothing between callbacks: each one rehydrates it from the latest
// stored record, feeds it the host's evidence as it asks, and carries out its verdict under the session's lock.
import { setupEffect } from "@xstate/effect";
import { Function, Predicate, Schema } from "effect";
import { initialTransition, transition } from "xstate";
import type { EventFromLogic, SnapshotFrom } from "xstate";

import { MessageIdSchema } from "../../platform/host-id.ts";
import type { MessageId } from "../../platform/host-id.ts";
import { queued } from "./command.ts";
import {
  BLOCKED,
  compacted,
  handoff,
  HoldSchema,
  InboxKindSchema,
  isBusy,
  isUserKind,
  noProvenance,
  settling,
} from "./evidence.ts";
import type { InboxKind } from "./evidence.ts";
import {
  admitted,
  admitting,
  claimed,
  consumed,
  delivered,
  enqueued,
  hostFailed,
  isActive,
  isPaused,
  isWaiting,
  paused,
  planned,
  planRendered,
  PlanSchema,
  settled,
  ShipState,
  traced,
  unplanned,
  unqueued,
  woken,
} from "./state.ts";

const relocated =
  "The session moved to another OpenCode location. Start a new ship there.";

const unconfirmed =
  "Could not confirm whether the queued Directorate ship prompt was delivered or cancelled. Check the exact inbox ID before resuming.";

const Ship = Schema.toType(ShipState);
const MessageID = Schema.toType(MessageIdSchema);
const Kind = Schema.toType(InboxKindSchema);

// ---------- the evidence the handoff asks for ----------
/** The host's history, to tell whether the plan's marker was promoted, a checkpoint hides it, or another input leads. */
class Promotion extends Schema.TaggedClass<
  Promotion,
  { readonly brand: unique symbol }
>()("Promotion", { plan: Schema.toType(PlanSchema) }) {}

/** Whether the step policy still calls for the plan's text, from the seal and the tree as they are now. */
class Replan extends Schema.TaggedClass<
  Replan,
  { readonly brand: unique symbol }
>()("Replan", { plan: Schema.toType(PlanSchema) }) {}

/** The host's history, to tell whether a checkpoint hides the plan whose marker was just delivered. */
class Checkpoint extends Schema.TaggedClass<
  Checkpoint,
  { readonly brand: unique symbol }
>()("Checkpoint", { plan: Schema.toType(PlanSchema) }) {}

/** What delivered input `id` is to Ship, read from the host's history. */
class Kinds extends Schema.TaggedClass<
  Kinds,
  { readonly brand: unique symbol }
>()("Kinds", { id: MessageID }) {}

/** The host's session record: where it is now, and whether its turn has settled. */
class HostSession extends Schema.TaggedClass<
  HostSession,
  { readonly brand: unique symbol }
>()("HostSession", {}) {}

/** Whether the host's history holds the ship's input, whose admission or delivery the ship never saw confirmed. */
class Admission extends Schema.TaggedClass<
  Admission,
  { readonly brand: unique symbol }
>()("Admission", {}) {}

/** What the host's history proves about the ship's last input; `failed` is how the host said the turn ended. */
class Proof extends Schema.TaggedClass<
  Proof,
  { readonly brand: unique symbol }
>()("Proof", { failed: Schema.optional(Schema.String) }) {}

/** Whether a subagent the next step depends on, among the messages since input `origin`, holds it back. */
class Blockers extends Schema.TaggedClass<
  Blockers,
  { readonly brand: unique symbol }
>()("Blockers", { origin: MessageID }) {}

export const NeedSchema = Schema.Union([
  Promotion,
  Replan,
  Checkpoint,
  Kinds,
  HostSession,
  Admission,
  Proof,
  Blockers,
]).pipe(Schema.toTaggedUnion("_tag"));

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

const ProofSchema = Schema.Union([Unproven, Untraced, Traced]).pipe(
  Schema.toTaggedUnion("_tag")
);

const isUnproven = ProofSchema.isAnyOf(["Unproven"]);

const isUntraced = ProofSchema.isAnyOf(["Untraced"]);

const isTraced = ProofSchema.isAnyOf(["Traced"]);

// ---------- verdicts ----------
/** Nothing more to do in this callback once `write`, if any, is stored: the ship waits, pauses, or records evidence. */
class Settle extends Schema.TaggedClass<
  Settle,
  { readonly brand: unique symbol }
>()("Settle", { write: Schema.optional(Ship) }) {}

/** Store `write`, if any, and render `text` in place of the plan's marker in the model request. */
class Render extends Schema.TaggedClass<
  Render,
  { readonly brand: unique symbol }
>()("Render", { text: Schema.String, write: Schema.optional(Ship) }) {}

/** The input's turn is used up: run the step policy from `from`. With `pausesOnDefect`, a defect doing so pauses it. */
class Advance extends Schema.TaggedClass<
  Advance,
  { readonly brand: unique symbol }
>()("Advance", { from: Ship, pausesOnDefect: Schema.Boolean }) {}

/** A prior plugin instance drove the ship: reconcile it from the host's record, with how the host said the turn ended. */
class Reconcile extends Schema.TaggedClass<
  Reconcile,
  { readonly brand: unique symbol }
>()("Reconcile", { failed: Schema.optional(Schema.String) }) {}

/** Store the exact `intent` before sending the input, then `submitted` once the host admits it. */
class Submit extends Schema.TaggedClass<
  Submit,
  { readonly brand: unique symbol }
>()("Submit", { intent: Ship, submitted: Ship }) {}

/** Store `write`, if any, then gather the evidence `need` names and hand it back. */
class Ask extends Schema.TaggedClass<Ask, { readonly brand: unique symbol }>()(
  "Ask",
  { need: Schema.toType(NeedSchema), write: Schema.optional(Ship) }
) {}

/** What the handoff decided once it needs no more evidence. */
export const VerdictSchema = Schema.Union([
  Settle,
  Render,
  Advance,
  Reconcile,
  Submit,
]).pipe(Schema.toTaggedUnion("_tag"));

const StepSchema = Schema.Union([...VerdictSchema.members, Ask]).pipe(
  Schema.toTaggedUnion("_tag")
);

export const isAsk = StepSchema.isAnyOf(["Ask"]);

export const isRender = StepSchema.isAnyOf(["Render"]);

export const isSubmit = StepSchema.isAnyOf(["Submit"]);

// ---------- policy ----------
const settle = (write?: ShipState) => ({ verdict: Settle.make({ write }) });

const ask = (need: typeof NeedSchema.Type, write?: ShipState) => ({
  verdict: Ask.make({ need, write }),
});

const reached = (at: number, boundary: number | undefined) =>
  boundary !== undefined && at >= boundary;

/** A delivered input other than the ship's own hands control back while the ship's turn runs or its continuation waits. */
const yieldsTo = (ship: ShipState) =>
  isActive(ship) || (isWaiting(ship) && ship.inbox?.continuation === true);

/** What a settled input other than the ship's own leaves: a subagent's notice it waited on wakes it, or its cancellation stops it. */
const noticeSettled = (
  ship: ShipState,
  kind: InboxKind | undefined,
  settledAt: typeof SettledSchema.Type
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

  return queued(ship)
    ? undefined
    : paused(ship, "The waiting subagent's completion message was cancelled.");
};

/** Render the plan into a user turn, marking it rendered the first time; rendering proves nothing about the turn. */
const rendered = (ship: ShipState, text: string, userTurn: boolean) =>
  userTurn
    ? ({
        context: {
          verdict: Render.make({
            text,
            write: ship.plan?.rendered ? undefined : planRendered(ship),
          }),
        },
        target: "rendering",
      } as const)
    : ({ context: settle(), target: "decided" } as const);

/** The ship's own queued input was delivered: a checkpoint may already hide a plan's marker, so the history says first. */
const deliveredOwn = (ship: ShipState, settledAt: typeof SettledSchema.Type) =>
  ship.plan?.id === settledAt.id
    ? ({
        context: ask(Checkpoint.make({ plan: ship.plan })),
        input: settledAt,
        target: "checkpointing",
      } as const)
    : ({
        context: settle(delivered(ship, settledAt.id, settledAt.at)),
        target: "decided",
      } as const);

/** The ship's input drove a turn that succeeded, so it is used up; a delivered plan never rendered did not drive it. */
const succeeded = (ship: ShipState) => {
  if (ship.plan && !ship.plan.rendered) {
    return {
      context: settle(paused(ship, noProvenance)),
      target: "decided",
    } as const;
  }

  // Consume this input's successful execution before deciding or waiting for a child result.
  const used = consumed(ship);

  if (Object.keys(used.awaiting ?? {}).length) {
    return { context: settle(used), target: "decided" } as const;
  }

  return {
    context: { verdict: Advance.make({ from: used, pausesOnDefect: true }) },
    target: "advancing",
  } as const;
};

/**
 * Ask what the host's history proves about `ship`'s input, storing `write` first. A ship this instance drove is
 * attributed as its live callbacks are; a prior instance's is recovered.
 */
const prove = (
  ship: ShipState,
  boot: string,
  at: number,
  failed?: string,
  write?: ShipState
) =>
  ship.boot === boot
    ? ({
        context: { ship, ...ask(Proof.make({ failed }), write) },
        input: { at, terminal: false },
        target: "attributing",
      } as const)
    : ({
        context: { ship, ...ask(Proof.make({ failed }), write) },
        target: "proving",
      } as const);

// ---------- events ----------
const RunSchema = Schema.Struct({ boot: Schema.String, pid: Schema.Finite });

/** An inbox item that settled: `id`, delivered or cancelled at `at`. */
const SettledSchema = Schema.Struct({
  at: Schema.Finite,
  delivered: Schema.Boolean,
  id: MessageID,
});

/** Where the plan's marker stands in the model request being assembled. */
const RequestSchema = Schema.Struct({
  /** The marker is in the request. */
  listed: Schema.Boolean,
  /** The plan's origin comes before the marker in the request. */
  originFirst: Schema.Boolean,
  /** The marker's entry is a user turn the plan can be rendered into. */
  userTurn: Schema.Boolean,
});

const machine = setupEffect({
  schemas: {
    context: Schema.Struct({
      ...RunSchema.fields,
      ship: Ship,
      verdict: Schema.toType(StepSchema),
    }),
    events: {
      admission: Schema.Struct({
        seen: Schema.Boolean,
        superseded: Schema.optional(Schema.String),
      }),
      admit: Schema.Struct({
        attachments: Schema.Boolean,
        checkpoint: Schema.optional(MessageID),
        id: MessageID,
        manual: Schema.Boolean,
        superseded: Schema.optional(Schema.String),
        text: Schema.String,
      }),
      blocked: Schema.Struct({ hold: Schema.optional(HoldSchema) }),
      checkpoint: Schema.Struct({ hidden: Schema.Boolean }),
      classified: Schema.Struct({ kind: Schema.optional(Kind) }),
      faulted: Schema.Struct({ message: Schema.String }),
      inquire: Schema.Struct({ at: Schema.Finite }),
      moved: Schema.Struct({}),
      promotion: Schema.Struct({
        hidden: Schema.Boolean,
        promoted: Schema.Boolean,
        superseded: Schema.optional(Schema.String),
      }),
      proof: Schema.Struct({ proof: Schema.toType(ProofSchema) }),
      reconcile: Schema.Struct({
        at: Schema.Finite,
        failed: Schema.optional(Schema.String),
      }),
      refused: Schema.Struct({
        message: Schema.String,
        uncertain: Schema.Boolean,
      }),
      render: RequestSchema,
      replanned: Schema.Struct({ still: Schema.Boolean }),
      session: Schema.Struct({
        idle: Schema.Boolean,
        relocated: Schema.Boolean,
        settledAt: Schema.optional(Schema.Finite),
      }),
      settled: Schema.Struct({
        ...SettledSchema.fields,
        kind: Schema.optional(Kind),
      }),
      terminal: Schema.Struct({
        at: Schema.Finite,
        reason: Schema.optional(Schema.String),
      }),
      unacknowledged: Schema.Struct({}),
      unsent: Schema.Struct({ message: Schema.String }),
    },
    input: Schema.Struct({ ...RunSchema.fields, ship: Ship }),
  },
  states: {
    advancing: {},
    attributing: {
      schemas: {
        input: Schema.Struct({
          at: Schema.Finite,
          fallback: Schema.optional(Ship),
          terminal: Schema.Boolean,
        }),
      },
    },
    blocking: { schemas: { input: Schema.Struct({ known: Ship }) } },
    checkpointing: { schemas: { input: SettledSchema } },
    classifying: { schemas: { input: SettledSchema } },
    confirming: {
      schemas: {
        input: Schema.Struct({
          at: Schema.Finite,
          failed: Schema.optional(Schema.String),
        }),
      },
    },
    decided: {},
    delegating: {},
    inquiring: {
      schemas: { input: Schema.Struct({ at: Schema.Finite, id: MessageID }) },
    },
    promoting: { schemas: { input: RequestSchema } },
    proving: {},
    reconciling: {
      schemas: {
        input: Schema.Struct({
          at: Schema.Finite,
          failed: Schema.optional(Schema.String),
        }),
      },
    },
    rendering: {},
    replanning: {
      schemas: { input: Schema.Struct({ userTurn: Schema.Boolean }) },
    },
    restore: {},
    stored: {
      states: {
        complete: {},
        paused: {},
        running: { states: { active: {}, waiting: {} } },
      },
    },
    submitting: { schemas: { input: Schema.Struct({ submitted: Ship }) } },
  },
}).createMachine({
  context: ({ input }) => ({ ...input, verdict: Settle.make({}) }),
  id: "handoff",
  initial: "restore",
  states: {
    advancing: { type: "final" },
    /**
     * What the history proves about the input of a ship this instance drives. A proven delivery counts even when its
     * callback was missed, and a turn since it that failed, or a user's input, stops the ship even when its callback
     * was missed. Without proof, a terminal callback for a delivered input still attributes its turn; nothing else does.
     */
    attributing: {
      on: {
        proof: ({ context: { ship }, event: { proof }, input }) => {
          if (isTraced(proof)) {
            const known = isWaiting(ship)
              ? delivered(ship, proof.origin, input.at)
              : ship;

            return proof.reason
              ? {
                  context: settle(paused(known, proof.reason)),
                  target: "decided",
                }
              : succeeded(known);
          }

          return input.terminal && !isWaiting(ship)
            ? succeeded(ship)
            : { context: settle(input.fallback), target: "decided" };
        },
      },
    },
    /** The proven turn succeeded: an awaited subagent or the review's Liaison may still hold the next step back. */
    blocking: {
      on: {
        blocked: ({ context: { ship }, event, input: { known } }) => {
          const { hold } = event;

          if (hold !== undefined) {
            return isBusy(hold)
              ? { context: settle(), target: "decided" }
              : {
                  context: settle(paused(known, BLOCKED[hold])),
                  target: "decided",
                };
          }

          // Recompute the next step from the seal and current tree, not the old prompt text.
          return {
            context: {
              verdict: Advance.make({
                from: ship.plan?.rendered === false ? unplanned(known) : known,
                pausesOnDefect: false,
              }),
            },
            target: "advancing",
          };
        },
      },
    },
    /** The ship's own marker was delivered: a checkpoint may already hide it. */
    checkpointing: {
      on: {
        checkpoint: ({ context: { ship }, event, input }) => ({
          context: settle(
            event.hidden
              ? unqueued(ship, compacted)
              : delivered(ship, input.id, input.at)
          ),
          target: "decided",
        }),
      },
    },
    /** A delivered input of unknown kind: the user's hands control back, a notice may wake the ship. */
    classifying: {
      on: {
        classified: ({ context: { ship }, event: { kind }, input }) => {
          if (kind === undefined) {
            return {
              context: settle(
                paused(
                  ship,
                  `Could not classify delivered input ${input.id}; Ship yielded control. Use /directorate-ship resume when ready.`
                )
              ),
              target: "decided",
            };
          }

          return {
            context: settle(
              isUserKind(kind)
                ? paused(ship, handoff)
                : noticeSettled(ship, kind, input)
            ),
            target: "decided",
          };
        },
      },
    },
    /** Recover a proven admission, but never reissue an input that may have been cancelled. */
    confirming: {
      on: {
        admission: ({ context: { boot, ship }, event, input }) => {
          const submitted = admitted(ship);
          const { inbox, plan } = submitted;

          if (!inbox || !plan) {
            return {
              context: settle(paused(submitted, noProvenance)),
              target: "decided",
            };
          }

          if (event.seen) {
            return prove(submitted, boot, input.at, input.failed, submitted);
          }

          return {
            context: settle(
              event.superseded
                ? unqueued(submitted, event.superseded)
                : paused(submitted, unconfirmed)
            ),
            target: "decided",
          };
        },
      },
    },
    decided: { type: "final" },
    delegating: { type: "final" },
    /** Whether the history holds the input the ship still names as queued: a promoted one is delivered, callback or not. */
    inquiring: {
      on: {
        admission: ({ context: { ship }, event, input }) =>
          event.seen
            ? deliveredOwn(ship, { ...input, delivered: true })
            : { context: settle(), target: "decided" },
      },
    },
    /** The plan's marker is in the request: is it promoted, hidden, and still the ship's to render? */
    promoting: {
      on: {
        promotion: ({ context: { boot, ship }, event, input }) => {
          const { plan } = ship;

          const promoted =
            input.listed ||
            ship.inbox?.deliveredAt !== undefined ||
            event.promoted;

          if (!plan || !promoted) {
            return { context: settle(), target: "decided" };
          }

          // Completed checkpoints come from stored history, not the speculative compaction request.
          if (event.hidden) {
            return {
              context: settle(unqueued(ship, compacted)),
              target: "decided",
            };
          }

          if (!input.listed) {
            return { context: settle(), target: "decided" };
          }

          const reason = input.originFirst ? event.superseded : noProvenance;

          if (reason) {
            return {
              context: settle(paused(ship, reason)),
              target: "decided",
            };
          }

          // A plan that waited out a reload or restart may be for a tree that has since moved.
          if (!plan.rendered && ship.boot !== boot) {
            return {
              context: ask(Replan.make({ plan })),
              input: { userTurn: input.userTurn },
              target: "replanning",
            };
          }

          return rendered(ship, plan.text, input.userTurn);
        },
      },
    },
    /** What the host recorded since the ship's input: anything unproven waits or pauses. */
    proving: {
      on: {
        proof: ({ context: { boot, pid, ship }, event }) => {
          const ours = claimed(settled(ship), boot, pid);

          const { proof } = event;

          if (isUnproven(proof)) {
            return { context: settle(), target: "decided" };
          }

          if (isUntraced(proof)) {
            return {
              context: settle(paused(ours, proof.reason)),
              target: "decided",
            };
          }

          const known = traced(ours, proof.origin);

          return proof.reason
            ? {
                context: settle(paused(known, proof.reason)),
                target: "decided",
              }
            : {
                context: ask(Blockers.make({ origin: proof.origin })),
                input: { known },
                target: "blocking",
              };
        },
      },
    },
    /** The host's session record, before anything a prior plugin instance left, or a callback missed, is trusted. */
    reconciling: {
      on: {
        session: ({ context: { boot, ship }, event, input }) => {
          if (event.relocated) {
            return {
              context: settle(paused(ship, relocated)),
              target: "decided",
            };
          }

          // A turn still running, or one a restart orphaned, is the host's to finish.
          if (!event.idle) {
            return { context: settle(), target: "decided" };
          }

          // This instance's own callbacks for a turn that only just settled, such as its idle hook, may be on their way.
          if (ship.boot === boot && settling(event.settledAt, input.at)) {
            return { context: settle(), target: "decided" };
          }

          return ship.admitting
            ? {
                context: ask(Admission.make({})),
                input,
                target: "confirming",
              }
            : prove(ship, boot, input.at, input.failed);
        },
      },
    },
    rendering: { type: "final" },
    /** Leave a stale plan's marker inert, and the settled turn is reassessed. */
    replanning: {
      on: {
        replanned: ({ context: { ship }, event, input }) =>
          event.still && ship.plan
            ? rendered(ship, ship.plan.text, input.userTurn)
            : { context: settle(unplanned(ship)), target: "decided" },
      },
    },
    /** The ship as stored. */
    restore: {
      choice: ({ context }) => {
        if (isWaiting(context.ship)) {
          return { target: "stored.running.waiting" };
        }

        if (isActive(context.ship)) {
          return { target: "stored.running.active" };
        }

        return isPaused(context.ship)
          ? { target: "stored.paused" }
          : { target: "stored.complete" };
      },
      type: "choice",
    },
    stored: {
      initial: "complete",
      on: {
        /** A command is about to act on the ship: an input it still names as queued may have been delivered unseen. */
        inquire: ({ context: { ship }, event: { at } }) => {
          const id = queued(ship);

          return id
            ? {
                context: ask(Admission.make({})),
                input: { at, id },
                target: "inquiring",
              }
            : { context: settle(), target: "decided" };
        },
        /** An inbox item settled. The ship's own input settles whatever its status; another may hand control back. */
        settled: ({ context: { ship }, event }) => {
          const { at, delivered: isDelivered, id } = event;

          if (ship.inbox?.id !== id) {
            const notice = ship.notices?.[id];
            const kind = event.kind ?? (notice ? { child: notice } : undefined);

            if (isDelivered && yieldsTo(ship)) {
              if (kind === undefined) {
                return {
                  context: ask(Kinds.make({ id })),
                  input: { at, delivered: isDelivered, id },
                  target: "classifying",
                };
              }

              if (isUserKind(kind)) {
                return {
                  context: settle(paused(ship, handoff)),
                  target: "decided",
                };
              }
            }

            return {
              context: settle(noticeSettled(ship, kind, event)),
              target: "decided",
            };
          }

          if (ship.inbox.deliveredAt !== undefined) {
            return { context: settle(), target: "decided" };
          }

          if (!isDelivered) {
            return {
              context: settle(
                unqueued(
                  ship,
                  "The queued Directorate ship prompt was cancelled."
                )
              ),
              target: "decided",
            };
          }

          // The primary hook can run before the stream supplies proof of exact promotion.
          return deliveredOwn(ship, { at, delivered: isDelivered, id });
        },
      },
      states: {
        complete: {},
        paused: {},
        /** Waiting for its queued input to be delivered, or active while its turn runs or its subagents finish. */
        running: {
          initial: "active",
          on: {
            /** An active ship submits its next input: a manual prompt, or an automatic continuation's inert marker. */
            admit: ({ context: { ship }, event }) => {
              if (!isActive(ship)) {
                return;
              }

              const { manual } = event;

              if (!manual && event.superseded) {
                return {
                  context: settle(paused(ship, event.superseded)),
                  target: "#handoff.decided",
                };
              }

              const waiting = enqueued(
                ship,
                { continuation: !manual, id: event.id },
                event.attachments
              );

              /** The continuation's prompt, rendered once the host promotes its marker. */
              const planFor = (origin: MessageId) => {
                const plan = {
                  id: event.id,
                  origin,
                  rendered: false,
                  text: event.text,
                };

                return event.checkpoint
                  ? { ...plan, checkpoint: event.checkpoint }
                  : plan;
              };

              const { origin } = ship;

              const submitted =
                !manual && origin ? planned(waiting, planFor(origin)) : waiting;

              // The user is here to retry, so a manual intent is already paused; an automatic one stays
              // `admitting` so recovery can confirm delivery or pause without reissuing it.
              const intent = manual
                ? paused(submitted, "Could not send the ship prompt.")
                : admitting(submitted);

              return {
                context: { verdict: Submit.make({ intent, submitted }) },
                input: { submitted },
                target: "#handoff.submitting",
              };
            },
            /** Advancing a consumed turn died: an active ship stops rather than leave a turn without a next step. */
            faulted: ({ context: { ship }, event }) =>
              isActive(ship)
                ? {
                    context: settle(paused(ship, event.message)),
                    target: "#handoff.decided",
                  }
                : undefined,
            /** The session moved to another OpenCode location. */
            moved: ({ context: { ship } }) => ({
              context: settle(paused(ship, relocated)),
              target: "#handoff.decided",
            }),
            /** A sweep, or a prior boot's terminal event: the host's record settles what a missed callback left. */
            reconcile: ({ event }) => ({
              context: ask(HostSession.make({})),
              input: event,
              target: "#handoff.reconciling",
            }),
            /** A model request is being assembled: the plan renders only once the host promoted its exact marker. */
            render: ({ context: { ship }, event }) => {
              const { inbox, plan } = ship;

              if (!plan || inbox?.id !== plan.id) {
                return { context: settle(), target: "#handoff.decided" };
              }

              return {
                context: ask(Promotion.make({ plan })),
                input: event,
                target: "#handoff.promoting",
              };
            },
            /** The session's execution ended, at `at`, failing for `reason` if it did not succeed. */
            terminal: ({ context: { boot, ship }, event }) => {
              const { at, reason } = event;

              // This instance did not see the whole turn: the host's record decides, including how the turn ended.
              if (ship.boot !== boot) {
                return {
                  context: { verdict: Reconcile.make({ failed: reason }) },
                  target: "#handoff.delegating",
                };
              }

              // The host does not attribute a busy period to any one queued input, but its history may show the input
              // was promoted, its delivery callback missed, and how its turns ended; otherwise the outcome is only noted.
              if (isWaiting(ship)) {
                return {
                  context: ask(Proof.make({ failed: reason })),
                  input: {
                    at,
                    fallback:
                      reason === undefined
                        ? undefined
                        : hostFailed(ship, reason),
                    terminal: true,
                  },
                  target: "#handoff.attributing",
                };
              }

              const related = reached(at, ship.inbox?.deliveredAt);
              const wokeForChild = !ship.inbox && reached(at, ship.wokeAt);

              if (!related && !wokeForChild) {
                return { context: settle(), target: "#handoff.decided" };
              }

              if (reason !== undefined) {
                return {
                  context: settle(paused(ship, reason)),
                  target: "#handoff.decided",
                };
              }

              // A success is attributed only if no turn since the input failed unseen and no user's input came after it.
              return {
                context: ask(Proof.make({})),
                input: { at, terminal: true },
                target: "#handoff.attributing",
              };
            },
          },
          states: {
            active: {},
            waiting: {},
          },
        },
      },
    },
    /**
     * The intent is being stored, then the input sent, then its admission stored. An input never sent cannot be queued;
     * a typed refusal precedes enqueue, a defect or interruption may not; an admitted input is queued whatever its write.
     */
    submitting: {
      on: {
        refused: ({ event, input: { submitted } }) =>
          event.uncertain
            ? {
                context: settle(
                  paused(
                    submitted,
                    `Could not confirm whether OpenCode queued the ship prompt: ${event.message}`
                  )
                ),
                target: "decided",
              }
            : {
                context: settle(
                  unqueued(
                    submitted,
                    `Could not send the ship prompt: ${event.message}`
                  )
                ),
                target: "decided",
              },
        unacknowledged: ({ input: { submitted } }) => ({
          context: settle(submitted),
          target: "decided",
        }),
        unsent: ({ event, input: { submitted } }) => ({
          context: settle(
            unqueued(
              submitted,
              `Could not send the ship prompt: ${event.message}`
            )
          ),
          target: "decided",
        }),
      },
    },
  },
});

export type Handoff = SnapshotFrom<typeof machine>;

export type HandoffEvent = EventFromLogic<typeof machine>;

/** The handoff for the stored `ship`, as this plugin instance's run sees it, once it has taken `event`. */
export const handOff = (
  ship: ShipState,
  run: typeof RunSchema.Type,
  event: HandoffEvent
) =>
  transition(
    machine,
    initialTransition(machine, { ...run, ship })[0],
    event
  )[0];

/** The handoff after `event`, or none when it does not take it. */
export const continued = (current: Handoff, event: HandoffEvent) => {
  const [next] = transition(machine, current, event);

  return next === current ? undefined : next;
};

/** What the handoff decided to store before anything else, if anything. */
export const writeOf = (current: Handoff | undefined) =>
  current &&
  StepSchema.match(current.context.verdict, {
    Advance: Function.constUndefined,
    Ask: ({ write }) => write,
    Reconcile: Function.constUndefined,
    Render: ({ write }) => write,
    Settle: ({ write }) => write,
    Submit: Function.constUndefined,
  });
