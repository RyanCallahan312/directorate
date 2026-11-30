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
import type { SharedHolding } from "./registry.ts";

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
  close: Effect.Effect<void>,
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

  const fenceAndForgetIfLastUser = () => {
    retainedUsers -= 1;

    if (retainedUsers > 0) {
      return false;
    }

    retainsFenced = true;
    forget();

    return true;
  };

  return {
    onLost,
    ready: () => run(ready),
    release: () =>
      fenceAndForgetIfLastUser()
        ? run(sendReleaseAndClose(actor, close))
        : Promise.resolve(),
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
