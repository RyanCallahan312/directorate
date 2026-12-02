import { Schema } from "effect";

import { EpochMillis } from "../../platform/stored.ts";
import { drove, ProofSchema } from "./handoff.ts";
import type { Proof } from "./handoff.ts";
import { MessageID, TriggerFields } from "./job.ts";
import type { TerminalTrigger } from "./job.ts";
import type { RunSchema } from "./run.ts";
import {
  claimed,
  consumed,
  hostFailed,
  isActive,
  isPaused,
  isShipRunning,
  isWaiting as awaitsRecordedOwnDelivery,
  paused,
  queued,
  clearTurnState,
  ShipState,
  traced,
} from "./state.ts";

export const Ship = Schema.toType(ShipState);

export class WriteDecision extends Schema.TaggedClass<
  WriteDecision,
  { readonly brand: unique symbol }
>()("Write", { ship: Ship, status: Schema.optional(Schema.String) }) {}

export class SubmitDecision extends Schema.TaggedClass<
  SubmitDecision,
  { readonly brand: unique symbol }
>()("Submit", {
  id: MessageID,
  intent: Ship,
  manual: Schema.Boolean,
  submitted: Ship,
  text: Schema.String,
}) {}

export class FaultDecision extends Schema.TaggedClass<
  FaultDecision,
  { readonly brand: unique symbol }
>()("Fault", { message: Schema.String }) {}

export class NoDecision extends Schema.TaggedClass<
  NoDecision,
  { readonly brand: unique symbol }
>()("None", {}) {}

export const DecisionSchema = Schema.Union([
  WriteDecision,
  SubmitDecision,
  FaultDecision,
  NoDecision,
]).pipe(Schema.toTaggedUnion("_tag"));

export class AdvanceMode extends Schema.TaggedClass<
  AdvanceMode,
  { readonly brand: unique symbol }
>()("Advance", {
  from: Ship,
  manual: Schema.Boolean,
  pausesOnDefect: Schema.Boolean,
}) {}

export class StartMode extends Schema.TaggedClass<
  StartMode,
  { readonly brand: unique symbol }
>()("Start", { attachments: Schema.Boolean, request: Schema.String }) {}

export const ModeSchema = Schema.Union([AdvanceMode, StartMode]).pipe(
  Schema.toTaggedUnion("_tag")
);

export const RestingShipSchema = Schema.TaggedUnion({
  Absent: {},
  Complete: {},
  Executing: {},
  ParkedForChildren: {},
  PausedClear: {},
  PausedPending: {},
  Waiting: {},
  WokenByNotice: {},
});

const awaitsChildren = (ship: ShipState) =>
  Object.keys(ship.awaiting ?? {}).length > 0;

export const restingShip = (ship: ShipState | undefined) => {
  const rest = RestingShipSchema.cases;

  if (!ship) {
    return rest.Absent.make({});
  }

  if (awaitsRecordedOwnDelivery(ship)) {
    return rest.Waiting.make({});
  }

  if (isActive(ship)) {
    const betweenOwnTurns = !ship.inbox;

    if (betweenOwnTurns && ship.wokeAt !== undefined) {
      return rest.WokenByNotice.make({});
    }

    return betweenOwnTurns && awaitsChildren(ship)
      ? rest.ParkedForChildren.make({})
      : rest.Executing.make({});
  }

  if (isPaused(ship)) {
    return queued(ship)
      ? rest.PausedPending.make({})
      : rest.PausedClear.make({});
  }

  return rest.Complete.make({});
};

export const TerminalEvidence = Schema.TaggedUnion({
  Attribute: {
    evidence: Schema.Struct({
      at: EpochMillis,
      failed: Schema.optional(Schema.String),
      fallback: Schema.optional(Ship),
      ship: Ship,
    }),
  },
  Ignore: {},
  Pause: { ship: Ship },
  Reconcile: { failed: TriggerFields.terminal.reason, ship: Ship },
});

export const assessTerminal = (
  ship: ShipState | undefined,
  currentBoot: (typeof RunSchema.Type)["boot"],
  { at, reason }: TerminalTrigger
) => {
  const terminal = TerminalEvidence.cases;

  if (!ship || !isShipRunning(ship)) {
    return terminal.Ignore.make({});
  }

  if (ship.boot !== currentBoot) {
    return terminal.Reconcile.make({ failed: reason, ship });
  }

  if (awaitsRecordedOwnDelivery(ship)) {
    return terminal.Attribute.make({
      evidence: {
        at,
        failed: reason,
        fallback: reason === undefined ? undefined : hostFailed(ship, reason),
        ship,
      },
    });
  }

  if (!drove(ship, at)) {
    return terminal.Ignore.make({});
  }

  return reason === undefined
    ? terminal.Attribute.make({ evidence: { at, ship } })
    : terminal.Pause.make({ ship: paused(ship, reason) });
};

export const TurnConsumption = Schema.TaggedUnion({
  Advance: { from: Ship },
  Store: { ship: Ship },
});

export const consumeSucceededTurn = (ship: ShipState, unproven: string) => {
  const outcome = TurnConsumption.cases;

  if (ship.plan && !ship.plan.rendered) {
    return outcome.Store.make({ ship: paused(ship, unproven) });
  }

  const used = consumed(ship);

  return awaitsChildren(used)
    ? outcome.Store.make({ ship: used })
    : outcome.Advance.make({ from: used });
};

export const RecoveryEvidence = Schema.TaggedUnion({
  AssessBlockers: { known: Ship, origin: MessageID },
  Pause: { ship: Ship },
  Wait: {},
});

export const assessRecovery = (
  ship: ShipState,
  proof: Proof,
  run: typeof RunSchema.Type
) => {
  const ours = claimed(clearTurnState(ship), run.boot, run.pid);
  const verdict = RecoveryEvidence.cases;

  return ProofSchema.match(proof, {
    Traced: ({ origin, reason }) => {
      const known = traced(ours, origin);

      return reason
        ? verdict.Pause.make({ ship: paused(known, reason) })
        : verdict.AssessBlockers.make({ known, origin });
    },
    Unproven: () => verdict.Wait.make({}),
    Untraced: ({ reason }) =>
      verdict.Pause.make({ ship: paused(ours, reason) }),
  });
};
