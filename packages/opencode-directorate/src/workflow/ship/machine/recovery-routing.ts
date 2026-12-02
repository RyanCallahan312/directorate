import type { EpochMillis } from "../../../platform/stored.ts";
import {
  AdvanceMode,
  assessRecovery,
  consumeSucceededTurn,
  RecoveryEvidence,
  TurnConsumption,
} from "../decision.ts";
import type { StartMode } from "../decision.ts";
import { noProvenance } from "../evidence.ts";
import type { Proof, Settled } from "../handoff.ts";
import type { Context } from "../protocol.ts";
import type { ShipState } from "../state.ts";
import { delivered as withDeliveredOwnInput } from "../state.ts";
import { commit, finished, continueJob } from "./job-routing.ts";

export const deliveredOwn = (
  context: Context,
  ship: ShipState,
  { at, id }: Settled
) =>
  ship.plan?.id === id
    ? continueJob(context, {
        input: { at, id, plan: ship.plan, ship },
        intent: "CheckCheckpoint",
      })
    : commit(context, withDeliveredOwnInput(ship, id, at));

export const advance = (context: Context, mode: AdvanceMode | StartMode) =>
  continueJob(context, {
    input: { base: context.ship, mode },
    intent: "DecideNextStep",
  });

export const succeeded = (context: Context, ship: ShipState) =>
  TurnConsumption.match(consumeSucceededTurn(ship, noProvenance), {
    Advance: ({ from }) =>
      advance(
        context,
        AdvanceMode.make({ from, manual: false, pausesOnDefect: true })
      ),
    Store: ({ ship: write }) => commit(context, write),
  });

export const prove = (
  context: Context,
  ship: ShipState,
  at: typeof EpochMillis.Type,
  failed: string | undefined,
  write?: ShipState
) =>
  ship.boot === context.run.boot
    ? continueJob(context, {
        input: { at, failed, ship, terminal: false, write },
        intent: "AttributeTurn",
      })
    : continueJob(context, {
        input: { failed, ship, write },
        intent: "ReadPriorProof",
      });

export const recovered = (context: Context, ship: ShipState, proof: Proof) =>
  RecoveryEvidence.match(assessRecovery(ship, proof, context.run), {
    AssessBlockers: ({ known, origin }) =>
      continueJob(context, {
        input: { known, origin, ship },
        intent: "AssessBlockers",
      }),
    Pause: ({ ship: write }) => commit(context, write),
    Wait: () => finished(context),
  });
