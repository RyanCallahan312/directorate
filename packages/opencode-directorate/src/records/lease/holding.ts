import { createEffectActor, sendAndAwait, waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Clock, Effect, Exit, Function, Random, Scope } from "effect";

import { processLock } from "#platform/platform.ts";
import { LeaseFile } from "#records/lease/file.ts";
import {
  holdingAcceptsUsers,
  holdingIsLive,
  HoldingLoss,
  holdingMachine,
  holdingStopped,
  leaseWasLost,
  leaseWasPlaced,
  placementEvidence,
  placementSettled,
} from "#records/lease/machine.ts";
import { LeaseUnplaced, PlacementSchema } from "#records/lease/protocol.ts";
import { holdingKey, leaseRegistry } from "#records/lease/registry.ts";
import type { SharedHolding } from "#records/lease/registry.ts";

type HoldingActor = EffectActor<typeof holdingMachine>;

const sendReleaseAndClose = (actor: HoldingActor, close: Effect.Effect<void>) =>
  Effect.suspend(() =>
    holdingIsLive(actor.getSnapshot())
      ? sendAndAwait(actor, { type: "RELEASE" }).pipe(
          Effect.ignore,
          Effect.andThen(waitFor(actor, holdingStopped)),
          Effect.ignore
        )
      : Effect.void
  ).pipe(Effect.andThen(close));

const holdingUsers = (
  actor: HoldingActor,
  run: <A>(effect: Effect.Effect<A>) => Promise<A>,
  releaseLastUser: Effect.Effect<void>,
  onLost: SharedHolding["onLost"],
  forget: () => void,
  token: string
): SharedHolding => {
  let retainedUsers = 0;
  let retainsFenced = false;

  const ready = waitFor(actor, placementSettled).pipe(
    Effect.map(leaseWasPlaced),
    Effect.orElseSucceed(() => false)
  );

  const fenceIfLastUser = () => {
    retainedUsers -= 1;

    if (retainedUsers > 0) {
      return false;
    }

    retainsFenced = true;

    return true;
  };

  return {
    onLost,
    ready: () => run(ready),
    release: () => {
      if (!fenceIfLastUser()) {
        return Promise.resolve();
      }

      const released = run(releaseLastUser);
      forget();

      return released;
    },
    released: () => run(waitFor(actor, holdingStopped).pipe(Effect.ignore)),
    retain: () => {
      if (retainsFenced || !holdingAcceptsUsers(actor.getSnapshot())) {
        return false;
      }

      retainedUsers += 1;

      return true;
    },
    token: () => token,
  };
};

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

  const notifyLeaseLost = Effect.sync(() => {
    forget();

    for (const listener of listeners.splice(0)) {
      listener();
    }
  });

  return { notifyLeaseLost, register };
};

const placementStopped = () =>
  new LeaseUnplaced({ message: "placing the lease stopped" });

const awaitPlacement = Effect.fnUntraced(function* awaitPlacement(
  actor: HoldingActor
) {
  const snapshot = yield* waitFor(actor, placementSettled).pipe(
    Effect.mapError(placementStopped)
  );

  const placement = placementEvidence(snapshot);

  if (placement === undefined) {
    return yield* placementStopped();
  }

  return yield* PlacementSchema.match(placement, {
    HeldElsewhere: (holder) => Effect.succeedSome(holder),
    LeaseUnplaced: (failure) => Effect.fail(failure),
    Placed: () => Effect.succeedNone,
  });
});

export const openHolding = Effect.fnUntraced(function* openHolding(
  root: string,
  pid: number,
  file: LeaseFile["Service"]
) {
  const key = holdingKey(pid, root);
  const { withPermit } = yield* processLock("serverLease");
  const context = yield* Effect.context<never>();
  const run = Effect.runPromiseWith(context);
  const token = `${pid}-${yield* Clock.currentTimeMillis}-${yield* Random.nextIntBetween(0, 0x7f_ff_ff_ff)}`;
  const holdingScope = yield* Scope.make();
  const registered = Array.of<SharedHolding>();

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
    Effect.provideService(HoldingLoss, loss.notifyLeaseLost),
    Effect.provideService(Scope.Scope, holdingScope)
  );

  const releaseLastUser = withPermit(
    key,
    sendReleaseAndClose(actor, Scope.close(holdingScope, Exit.void))
  );

  const holding = holdingUsers(
    actor,
    run,
    releaseLastUser,
    (listener) => loss.register(actor, listener),
    forget,
    token
  );

  registered.push(holding);
  holding.retain();
  leaseRegistry()[key] = holding;

  return { holding, placed: awaitPlacement(actor) };
});
