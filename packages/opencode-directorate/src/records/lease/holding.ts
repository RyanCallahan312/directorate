import { createEffectActor, sendAndAwait, waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Clock, Effect, Exit, Latch, Random, Scope } from "effect";

import { processLock } from "#platform/platform.ts";
import { LeaseFile } from "#records/lease/file.ts";
import {
  holdingAcceptsUsers,
  holdingIsLive,
  HoldingLoss,
  holdingMachine,
  holdingStopped,
  leaseWasPlaced,
  placementEvidence,
  placementSettled,
} from "#records/lease/machine.ts";
import { LeaseUnplaced, PlacementSchema } from "#records/lease/protocol.ts";
import {
  holdingKey,
  holdingUserCount,
  leaseRegistry,
} from "#records/lease/registry.ts";
import { LeaseTokenSchema } from "#records/lease/token.ts";
import type { LeaseToken } from "#records/lease/token.ts";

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
  releaseLastUser: Effect.Effect<void>,
  lost: Effect.Effect<void>,
  forget: () => void,
  token: LeaseToken
) => {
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
    lost,
    ready,
    release: Effect.suspend(() => {
      if (!fenceIfLastUser()) {
        return Effect.void;
      }

      forget();

      return releaseLastUser;
    }),
    released: waitFor(actor, holdingStopped).pipe(Effect.ignore),
    retain: () => {
      if (retainsFenced || !holdingAcceptsUsers(actor.getSnapshot())) {
        return false;
      }

      retainedUsers += 1;

      return true;
    },
    token,
    get [holdingUserCount](): number {
      return retainedUsers;
    },
  };
};

export type SharedHolding = ReturnType<typeof holdingUsers>;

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

  const token = LeaseTokenSchema.make(
    `${pid}-${yield* Clock.currentTimeMillis}-${yield* Random.nextIntBetween(0, 0x7f_ff_ff_ff)}`
  );

  const holdingScope = yield* Scope.make();
  const registered = Array.of<SharedHolding>();
  const lost = Latch.makeUnsafe(false);

  const forget = () => {
    const holdings = leaseRegistry();

    const current = holdings.get(key);

    if (current !== undefined && registered.includes(current)) {
      holdings.delete(key);
    }
  };

  const notifyLeaseLost = Effect.sync(forget).pipe(
    Effect.andThen(lost.open),
    Effect.asVoid
  );

  const actor = yield* createEffectActor(holdingMachine, {
    input: { root, token },
  }).pipe(
    Effect.provideService(LeaseFile, file),
    Effect.provideService(HoldingLoss, notifyLeaseLost),
    Effect.provideService(Scope.Scope, holdingScope)
  );

  const releaseLastUser = withPermit(
    key,
    sendReleaseAndClose(actor, Scope.close(holdingScope, Exit.void))
  );

  const holding = holdingUsers(
    actor,
    releaseLastUser,
    lost.await,
    forget,
    token
  );

  registered.push(holding);
  holding.retain();
  leaseRegistry().set(key, holding);

  return { holding, placed: awaitPlacement(actor) };
});
