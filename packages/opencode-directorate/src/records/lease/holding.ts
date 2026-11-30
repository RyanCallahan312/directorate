import { createEffectActor, sendAndAwait, waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Clock, Effect, Exit, Function, Random, Scope } from "effect";

import { LeaseFile } from "./file.ts";
import { HoldingLoss } from "./loss-listeners.ts";
import { holdingMachine } from "./machine/machine.ts";
import {
  holdingAcceptsUsers,
  holdingIsLive,
  holdingStopped,
  leaseWasLost,
  leaseWasPlaced,
  placementEvidence,
  placementSettled,
} from "./machine/selectors.ts";
import { LeaseUnplaced, PlacementEvidence } from "./protocol.ts";
import { holdingKey, leaseRegistry } from "./registry.ts";
import type { LeaseHolding } from "./registry.ts";

type HoldingActor = EffectActor<typeof holdingMachine>;

const holdingUsers = (
  actor: HoldingActor,
  run: <A>(effect: Effect.Effect<A>) => Promise<A>,
  close: Effect.Effect<void>,
  onLost: LeaseHolding["onLost"],
  forget: () => void,
  token: string
): LeaseHolding => {
  let count = 0;
  let letGo = false;

  /** Once placing has ended: whether this process holds the lease since (placed, and neither lost nor let go). */
  const ready = waitFor(actor, placementSettled).pipe(
    Effect.map(leaseWasPlaced),
    Effect.orElseSucceed(() => false)
  );

  return {
    onLost,
    ready: () => run(ready),
    /** Drops one user; the last one lets the holding go (at once), vacates the lease unless it was lost, and closes. */
    release: () => {
      count -= 1;

      if (count > 0) {
        return Promise.resolve();
      }

      letGo = true;
      forget();

      return run(
        Effect.suspend(() =>
          holdingIsLive(actor.getSnapshot())
            ? sendAndAwait(actor, { type: "RELEASE" }).pipe(
                Effect.ignore,
                Effect.andThen(waitFor(actor, holdingStopped)),
                Effect.ignore
              )
            : Effect.void
        ).pipe(Effect.andThen(close))
      );
    },
    released: () => run(waitFor(actor, holdingStopped).pipe(Effect.ignore)),
    /** Counts one more user unless the holding was let go, refused, failed, or lost. */
    retain: () => {
      if (letGo || !holdingAcceptsUsers(actor.getSnapshot())) {
        return false;
      }

      count += 1;

      return true;
    },
    token: () => token,
  };
};

/** The holding machine's desk over `root`'s lease file; `lose` tells the holding's listeners it was lost. */
const holdingLossListeners = (forget: () => void) => {
  const listeners: (() => void)[] = [];

  const register = (actor: HoldingActor, listener: () => void) => {
    if (leaseWasLost(actor.getSnapshot())) {
      listener();

      return Function.constVoid;
    }

    listeners.push(listener);

    return () => {
      const at = listeners.indexOf(listener);

      if (at !== -1) {
        listeners.splice(at, 1);
      }
    };
  };

  const notify = Effect.sync(() => {
    forget();

    for (const listener of listeners.splice(0)) {
      listener();
    }
  });

  return { notify, register };
};

/**
 * A new holding of `root` for this process: its machine starts placing the lease in a scope of the holding's own, and
 * the holding is registered before placement ends, so this process's other activations share it. What placing found.
 */
export const openHolding = Effect.fnUntraced(function* openHolding(
  root: string,
  pid: number,
  file: LeaseFile["Service"]
) {
  const key = holdingKey(pid, root);
  const context = yield* Effect.context<never>();
  const run = Effect.runPromiseWith(context);
  const token = `${pid}-${yield* Clock.currentTimeMillis}-${yield* Random.nextIntBetween(0, 0x7f_ff_ff_ff)}`;
  const holdingScope = yield* Scope.make();
  /** The holding once made: `forget` removes only that one from the registry. */
  const registered = Array.of<LeaseHolding>();

  const forget = () => {
    const holdings = leaseRegistry();

    const current = holdings[key];

    if (current !== undefined && registered.includes(current)) {
      Reflect.deleteProperty(holdings, key);
    }
  };

  const loss = holdingLossListeners(forget);

  const actor = yield* createEffectActor(holdingMachine, {
    input: { root, token },
  }).pipe(
    Effect.provideService(LeaseFile, file),
    Effect.provideService(HoldingLoss, loss.notify),
    Effect.provideService(Scope.Scope, holdingScope)
  );

  const holding = holdingUsers(
    actor,
    run,
    Scope.close(holdingScope, Exit.void),
    (listener) => loss.register(actor, listener),
    forget,
    token
  );

  registered.push(holding);
  holding.retain();
  leaseRegistry()[key] = holding;

  const result = yield* waitFor(actor, placementSettled).pipe(
    Effect.map(placementEvidence),
    Effect.orElseSucceed(() => placementEvidence(actor.getSnapshot()))
  );

  const placed = PlacementEvidence.match(result, {
    AwaitingPlacement: () => Effect.succeedNone,
    HeldElsewhere: (holder) => Effect.succeedSome(holder),
    LeaseUnplaced: ({ message }) => Effect.fail(new LeaseUnplaced({ message })),
    Placed: () => Effect.succeedNone,
    ReleaseAfterPlacement: () => Effect.succeedNone,
  });

  return { holding, placed };
});
