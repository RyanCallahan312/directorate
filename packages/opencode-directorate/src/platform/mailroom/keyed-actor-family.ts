import type { EffectActor } from "@xstate/effect";
import { createEffectActor, snapshots } from "@xstate/effect";
import type { Context, Duration } from "effect";
import { Deferred, Effect, Exit, Option, Scope, Stream } from "effect";
import type { AnyActorLogic, EventFromLogic, SnapshotFrom } from "xstate";

import type { ClaimKey } from "../claims.ts";
import { keyedLock } from "../keyed-lock.ts";
import type { ActivationRuntime } from "../mailroom.ts";
import { PumpDesk } from "../pump/desk.ts";
import { liveActor, newPumpHandle, send } from "../pump/handle.ts";
import type { PumpHandle } from "../pump/handle.ts";
import { pumpMachine } from "../pump/machine/machine.ts";
import { acceptsEntries, isPumpQuiet } from "../pump/machine/selectors.ts";
import type { DeliveryReceiptSchema } from "../pump/protocol.ts";
import { newPumpRegistry } from "../pump/pumps.ts";
import { bindPumpDesk } from "../pump/runtime.ts";
import { submitOnPump } from "../pump/submit.ts";
import type { RequestId } from "../reply-channel.ts";
import { commandPaths } from "./command-paths.ts";
import { TOOL_DEADLINE } from "./deadlines.ts";
import { localFamily } from "./local-family.ts";
import {
  AskTimedOut,
  MailroomClosed,
  WriterStopped,
} from "./request-failures.ts";

export interface FamilySpec<TLogic extends AnyActorLogic, K, HE, HR> {
  /** The key's claim in the Claims table: `reviewClaim`, `shipClaim`, or `bindingClaim`. */
  readonly claim: (key: K) => ClaimKey;
  /** Creates the key's actor with `createEffectActor`; the Scope it runs in is the Pump's. */
  readonly hydrate: (
    key: K
  ) => Effect.Effect<EffectActor<TLogic>, HE, HR | Scope.Scope>;
  readonly running: (actor: EffectActor<TLogic>) => boolean;
  readonly quiet: (actor: EffectActor<TLogic>) => boolean;
  readonly idle: (actor: EffectActor<TLogic>) => Effect.Effect<void>;
  readonly acceptedNow: (actor: EffectActor<TLogic>) => RequestId | undefined;
  readonly receipt: <E>(
    received: Effect.Effect<SnapshotFrom<TLogic>, E>
  ) => Effect.Effect<typeof DeliveryReceiptSchema.Type, E>;
  /** The family's cooperative cancel event for `requestId`. */
  readonly cancel: (requestId: RequestId) => EventFromLogic<TLogic>;
  /** The event that adopts an out-of-band change to the key's stored record, if its version moved since the actor's. */
  readonly stale?: (
    key: K,
    actor: EffectActor<TLogic>
  ) => Effect.Effect<Option.Option<EventFromLogic<TLogic>>>;
  /** The event the actor hears before it is stopped: a handover, an eviction, a drain, or a stand-down. */
  readonly yielding?: () => EventFromLogic<TLogic>;
}

export type Pumps<TLogic extends AnyActorLogic, K, HE> = ReturnType<
  typeof newPumpRegistry<PumpHandle<TLogic, K, HE>>
>;

interface FamilyLifecycle<TLogic extends AnyActorLogic, K, HE, HR> {
  readonly locks: Effect.Success<typeof keyedLock>;
  readonly pumps: Pumps<TLogic, K, HE>;
  readonly runtime: ActivationRuntime;
  readonly services: Context.Context<Exclude<HR, Scope.Scope>>;
  readonly spec: FamilySpec<TLogic, K, HE, HR>;
}

/** Fails `effect` with AskTimedOut once `deadline` passes, interrupting it (its entry is cancelled). */
const withDeadline =
  <K>(claimOf: (key: K) => ClaimKey) =>
  <A, E>(
    effect: Effect.Effect<A, E>,
    key: K,
    requestId: RequestId,
    deadline: Duration.Input
  ) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: deadline,
        orElse: () =>
          Effect.fail(new AskTimedOut({ key: claimOf(key), requestId })),
      })
    );

/**
 * Asks `claim`'s holder to step down: a holder with no Pump of its own has no writer and gives the claim back if it
 * still has it; otherwise its Pump stops after what is queued ahead (a hydration in flight, the command in hand),
 * and only then releases.
 */
const stepDown =
  <TLogic extends AnyActorLogic, K, HE>(
    pumps: Pumps<TLogic, K, HE>,
    claims: ActivationRuntime["claims"]
  ) =>
  (claim: ClaimKey, holder: string) =>
    Effect.suspend(() => {
      const handle = pumps.get(claim);

      if (!handle || handle.holder !== holder) {
        return claims.release(claim, holder).pipe(Effect.asVoid);
      }

      send(handle, { type: "STEP_DOWN" });

      return Deferred.await(handle.stopped).pipe(Effect.asVoid);
    });

/** Starts a Pump for `key` in a fresh Scope; it claims and hydrates on its own. */
const start =
  <TLogic extends AnyActorLogic, K, HE, HR>(
    state: FamilyLifecycle<TLogic, K, HE, HR>
  ) =>
  (key: K, claim: ClaimKey) =>
    Effect.gen(function* started() {
      const { pumps, runtime, services, spec } = state;
      const { nextId, root } = runtime;
      const scope = yield* Scope.fork(root, "sequential");
      const resource = yield* Scope.fork(scope, "sequential");

      const handle = newPumpHandle<TLogic, K, HE>(
        key,
        claim,
        nextId(),
        resource,
        spec.running
      );

      pumps.install(claim, handle);

      const pump = yield* createEffectActor(pumpMachine, {
        input: { claim, holder: handle.holder },
      }).pipe(
        Effect.provideService(
          PumpDesk,
          bindPumpDesk({
            forget: () => pumps.remove(claim, handle),
            handle,
            idle: spec.idle,
            liveActor,
            runtime,
            services,
            spec,
            stepDown: stepDown(pumps, runtime.claims),
          })
        ),
        Effect.provideService(Scope.Scope, scope)
      );

      handle.pump = Option.some(pump);

      // A stopped Pump's own Scope closes: nothing of it outlives its claim.
      yield* Deferred.await(handle.stopped).pipe(
        Effect.andThen(Scope.close(scope, Exit.void)),
        Effect.forkIn(root)
      );

      return handle;
    }).pipe(Effect.uninterruptible);

// Quiet while every Pump of this family has stopped, or idles with nothing queued in front of an idle actor.
const isQuiet =
  <TLogic extends AnyActorLogic, K, HE>(
    pumps: Pumps<TLogic, K, HE>,
    quiet: (actor: EffectActor<TLogic>) => boolean
  ) =>
  () =>
    pumps.values().every((handle) =>
      Option.exists(handle.pump, (pump) =>
        isPumpQuiet(pump, () =>
          Option.match(liveActor(handle), {
            onNone: () => true,
            onSome: quiet,
          })
        )
      )
    );

// Draining stops every Pump: its command in flight ends, its actor hears it is being stopped, then its Scope
// closes and its claim goes. A Pump started meanwhile is caught by the next pass.
const drainFamily = <TLogic extends AnyActorLogic, K, HE>(
  pumps: Pumps<TLogic, K, HE>
) => {
  const drain: Effect.Effect<void> = Effect.suspend(() => {
    const running = pumps
      .values()
      .filter((handle) => !Deferred.isDoneUnsafe(handle.stopped));

    if (!running.length) {
      return Effect.void;
    }

    return Effect.forEach(
      running,
      (handle) => {
        send(handle, { flush: true, type: "CLOSE" });

        return Deferred.await(handle.stopped);
      },
      { concurrency: "unbounded", discard: true }
    ).pipe(Effect.andThen(drain));
  });

  return drain;
};

/** The key's Pump, starting one if none takes entries; one that is stopping is waited for first. */
const pumpFor =
  <TLogic extends AnyActorLogic, K, HE, HR>(
    state: FamilyLifecycle<TLogic, K, HE, HR>
  ) =>
  (key: K) => {
    const { locks, pumps, runtime, spec } = state;
    const { refusing } = runtime;
    const claim = spec.claim(key);

    return locks.withPermit(
      claim,
      Effect.gen(function* pumped() {
        if (yield* refusing) {
          return yield* new MailroomClosed({ key: claim });
        }

        const found = pumps.get(claim);

        if (found && Option.exists(found.pump, acceptsEntries)) {
          return found;
        }

        if (found) {
          yield* Deferred.await(found.stopped);
        }

        if (yield* refusing) {
          return yield* new MailroomClosed({ key: claim });
        }

        return yield* start(state)(key, claim);
      })
    );
  };

const observations = <TLogic extends AnyActorLogic, K, HE>(
  runtime: ActivationRuntime,
  claim: (key: K) => ClaimKey,
  submit: ReturnType<typeof submitOnPump<TLogic, K, HE>>
) => {
  const bounded = withDeadline(claim);
  const { nextId } = runtime;

  /** The key's live actor, claiming and hydrating it if none runs here: an observer's place in the key's queue. */
  const liveFor = (key: K, requestId: RequestId) =>
    submit(
      key,
      "watch",
      () => Option.none(),
      requestId,
      Effect.succeed(true),
      Effect.void
    ).pipe(
      Effect.flatMap(([, handle]) =>
        Effect.fromOption(liveActor(handle)).pipe(
          Effect.mapError(() => new WriterStopped({ key: handle.claim }))
        )
      )
    );

  return {
    /**
     * A live Stream of the key's actor's snapshots, hydrating it if it does not run; it ends when the actor stops.
     * Claiming and hydrating wait at most a tool's deadline.
     */
    observe: (key: K) => {
      const requestId = nextId();

      return Stream.unwrap(
        bounded(liveFor(key, requestId), key, requestId, TOOL_DEADLINE).pipe(
          Effect.map((actor) => snapshots(actor))
        )
      );
    },
  };
};

export const keyedActorFamily =
  (runtime: ActivationRuntime) =>
  <TLogic extends AnyActorLogic, K, HE, HR = never>(
    spec: FamilySpec<TLogic, K, HE, HR>
  ) =>
    Effect.gen(function* openFamily() {
      const services = yield* Effect.context<Exclude<HR, Scope.Scope>>();
      const locks = yield* keyedLock;
      const pumps = newPumpRegistry<PumpHandle<TLogic, K, HE>>();
      const { registration } = runtime;
      registration.registerFamily(
        drainFamily(pumps),
        isQuiet(pumps, spec.quiet)
      );

      const submit = submitOnPump(
        pumpFor({ locks, pumps, runtime, services, spec }),
        registration.counted
      );

      const paths = commandPaths({
        bounded: withDeadline(spec.claim),
        claim: spec.claim,
        idle: spec.idle,
        liveActor,
        runtime,
        submit,
      });

      const local = localFamily(pumps, spec.claim);

      return {
        ...paths,
        ...local,
        ...observations(runtime, spec.claim, submit),
      };
    });
