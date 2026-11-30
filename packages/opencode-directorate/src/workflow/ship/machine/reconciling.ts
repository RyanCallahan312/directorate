import { Option } from "effect";

import {
  isTraced,
  isConfirmation,
  isRelocation,
  isWait,
  reconciliation,
  relinked,
  relocated,
} from "../handoff.ts";
import { delivered, isWaiting, paused } from "../state.ts";
import {
  aborted,
  adopt,
  commit,
  finished,
  giveWay,
  jobOf,
  restored,
  settleWith,
} from "./job-routing.ts";
import type { ShipSetup } from "./machine.ts";
import { prove, recovered, succeeded } from "./recovery-routing.ts";

export const attachingState = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress.attaching", {
    /**
     * Records the attach of the new seal, then asks its review to stamp it for the ship, interruptibly and
     * within a deadline. A stamp known to have landed is added to the chain; otherwise the review's own record
     * says what happened.
     */

    always: ({ context }) => giveWay(context),
    invoke: {
      input: ({ context, input }) => ({
        job: jobOf(context),
        seal: input.seal,
        sessionID: context.sessionID,
        write: input.write,
      }),
      onDone: ({ context, event }) => {
        const { failure, input } = event.output;

        return failure === undefined
          ? ({
              context: { ...context, attachPending: false },
              input: { write: input.write },
              target: "linking",
            } as const)
          : ({
              context,
              input: { seal: input.seal, why: failure },
              target: "repairing",
            } as const);
      },
      onError: ({ context }) => aborted(context),
      src: "attached",
    },
    tags: ["busy"],
  });

export const attributingState = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress.attributing", {
    /**
     * What the history proves about the input of a ship this instance drives. A proven delivery counts even
     * when its callback was missed, and a turn since it that failed, or a user's input, stops the ship even
     * when its callback was missed. Without proof, a terminal callback for a delivered input still attributes
     * its turn; nothing else does.
     */

    always: ({ context }) => giveWay(context),
    invoke: {
      input: ({ context, input }) => ({
        ...input,
        job: jobOf(context),
        sessionID: context.sessionID,
      }),
      onDone: ({ context, event }) => {
        const { input, value } = event.output;

        if (Option.isNone(value)) {
          return restored(context);
        }

        const { proof, written } = value.value;
        const current = adopt(context, written);
        const ship = written?.ship ?? input.ship;

        if (isTraced(proof)) {
          const known = isWaiting(ship)
            ? delivered(ship, proof.origin, input.at)
            : ship;

          return proof.reason
            ? commit(current, paused(known, proof.reason))
            : succeeded(current, known);
        }

        return input.terminal && !isWaiting(ship)
          ? succeeded(current, ship)
          : settleWith(current, input.fallback);
      },
      onError: ({ context }) => aborted(context),
      src: "attribution",
    },
    tags: ["busy"],
  });

export const provingState = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress.proving", {
    /** What the host recorded since a prior instance's input: anything unproven waits. */

    always: ({ context }) => giveWay(context),
    invoke: {
      input: ({ context, input }) => ({
        ...input,
        job: jobOf(context),
        sessionID: context.sessionID,
      }),
      onDone: ({ context, event }) => {
        const { input, value } = event.output;

        if (Option.isNone(value)) {
          return restored(context);
        }

        const { proof, written } = value.value;

        return recovered(
          adopt(context, written),
          written?.ship ?? input.ship,
          proof
        );
      },
      onError: ({ context }) => aborted(context),
      src: "recovery",
    },
    tags: ["busy"],
  });

export const reconcilingState = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress.reconciling", {
    /** The host's session record, before anything a prior instance left, or a callback missed, is trusted. */

    always: ({ context }) => giveWay(context),
    invoke: {
      input: ({ context, input }) => ({
        ...input,
        job: jobOf(context),
        sessionID: context.sessionID,
      }),
      onDone: ({ context, event }) => {
        const { input, value } = event.output;

        if (Option.isNone(value)) {
          return restored(context);
        }

        const { ship } = input;

        const step = reconciliation(
          ship,
          context.run.boot,
          value.value,
          input.at
        );

        if (isRelocation(step)) {
          return commit(context, paused(ship, relocated));
        }

        if (isWait(step)) {
          return finished(context);
        }

        return isConfirmation(step)
          ? ({
              context,
              input: { at: input.at, failed: input.failed, ship },
              target: "confirming",
            } as const)
          : prove(context, ship, input.at, input.failed);
      },
      onError: ({ context }) => aborted(context),
      src: "probed",
    },
    tags: ["busy"],
  });

export const repairingState = (setup: ShipSetup) =>
  setup.createStateConfig("live.progress.repairing", {
    /**
     * What an attach left unfinished, decided by the seal's review: asked again to stamp the seal for this ship
     * unless it names a ship already, ordered after any stamp still on its way. A seal that names this ship
     * joins the chain; one that names another, or is gone, stops a ship still going. Undecided (the review did
     * not answer, and its record names no ship yet), nothing is written and the attach stays pending: the watch
     * reconciles again, so a stamp that lands late still joins the chain.
     */

    always: ({ context }) => giveWay(context),
    invoke: {
      input: ({ context, input }) => ({
        job: jobOf(context),
        seal: input.seal,
        sessionID: context.sessionID,
        ship: context.owned ? context.ship?.id : undefined,
        why: input.why,
      }),
      onDone: ({ context, event }) => {
        const { input, value } = event.output;

        if (Option.isNone(value)) {
          return restored({ ...context, attachPending: true });
        }

        const { failure, write } = relinked(
          context.owned ? context.ship : undefined,
          input.seal,
          value.value,
          input.why
        );

        return {
          context: { ...context, attachPending: false },
          input: { failure, write },
          target: "linking",
        } as const;
      },
      onError: ({ context }) => aborted(context),
      src: "repaired",
    },
    tags: ["busy"],
  });
