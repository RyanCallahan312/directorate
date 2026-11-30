import { noProvenance } from "../evidence.ts";
import { isUnproven, isUntraced } from "../handoff.ts";
import type { Proof, Settled } from "../handoff.ts";
import type { StartMode } from "../logic.ts";
import { AdvanceMode } from "../logic.ts";
import type { Context } from "../protocol.ts";
import type { ShipState } from "../state.ts";
import {
  claimed,
  consumed,
  delivered,
  paused,
  settled,
  traced,
} from "../state.ts";
import { commit, finished } from "./job-routing.ts";

/** The ship's own queued input was delivered: a checkpoint may already hide a plan's marker, so the history says first. */
export const deliveredOwn = (context: Context, ship: ShipState, at: Settled) =>
  ship.plan?.id === at.id
    ? ({
        context,
        input: { at: at.at, id: at.id, plan: ship.plan, ship },
        target: "#ship.live.progress.checkpointing",
      } as const)
    : commit(context, delivered(ship, at.id, at.at));

/** Decides the next step: a new ship's kickoff, or the step after `from`, the ship whose turn is used up. */
export const advance = (context: Context, mode: AdvanceMode | StartMode) =>
  ({
    context,
    input: { base: context.ship, mode },
    target: "#ship.live.progress.deciding",
  }) as const;

/** The input's turn succeeded and is used up; a delivered plan never rendered did not drive it. */
export const succeeded = (context: Context, ship: ShipState) => {
  if (ship.plan && !ship.plan.rendered) {
    return commit(context, paused(ship, noProvenance));
  }

  // Consume this input's successful execution before deciding or waiting for a child result.
  const used = consumed(ship);

  return Object.keys(used.awaiting ?? {}).length
    ? commit(context, used)
    : advance(
        context,
        AdvanceMode.make({ from: used, manual: false, pausesOnDefect: true })
      );
};

/**
 * Asks what the host's history proves about `ship`'s input, storing `write` first. A ship this instance drove is
 * attributed as its live callbacks are; a prior instance's is recovered.
 */
export const prove = (
  context: Context,
  ship: ShipState,
  at: Context["now"],
  failed: string | undefined,
  write?: ShipState
) =>
  ship.boot === context.run.boot
    ? ({
        context,
        input: { at, failed, ship, terminal: false, write },
        target: "#ship.live.progress.attributing",
      } as const)
    : ({
        context,
        input: { failed, ship, write },
        target: "#ship.live.progress.proving",
      } as const);

/** What the history proves about a prior instance's ship: unproven waits, untraced or a reason stops, else blockers. */
export const recovered = (context: Context, ship: ShipState, proof: Proof) => {
  const ours = claimed(settled(ship), context.run.boot, context.run.pid);

  if (isUnproven(proof)) {
    return finished(context);
  }

  if (isUntraced(proof)) {
    return commit(context, paused(ours, proof.reason));
  }

  const known = traced(ours, proof.origin);

  return proof.reason
    ? commit(context, paused(known, proof.reason))
    : ({
        context,
        input: { known, origin: proof.origin, ship },
        target: "#ship.live.progress.blocking",
      } as const);
};
