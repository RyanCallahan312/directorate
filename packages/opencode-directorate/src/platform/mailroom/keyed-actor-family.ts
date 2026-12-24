import type { EffectActor } from "@xstate/effect";
import { createEffectActor, snapshots } from "@xstate/effect";
import type { Context, Duration } from "effect";
import { Deferred, Effect, Exit, Option, Ref, Scope, Stream } from "effect";
import type { AnyActorLogic, EventFromLogic, SnapshotFrom } from "xstate";

import type { ClaimKey } from "#platform/claims/claim-key.ts";
import { warnUnlessInterrupted } from "#platform/error.ts";
import type { ActivationRuntime } from "#platform/mailroom/activation-runtime.ts";
import { commandPaths } from "#platform/mailroom/command-paths.ts";
import { TOOL_DEADLINE } from "#platform/mailroom/deadlines.ts";
import { keyedLock } from "#platform/mailroom/keyed-lock.ts";
import { localFamily } from "#platform/mailroom/local-family.ts";
import { PumpDesk } from "#platform/mailroom/pump/desk.ts";
import {
  liveActor,
  newPumpHandle,
  send,
} from "#platform/mailroom/pump/handle.ts";
import type { PumpHandle } from "#platform/mailroom/pump/handle.ts";
import { pumpMachine } from "#platform/mailroom/pump/machine/machine.ts";
import {
  acceptsEntries,
  isPumpQuiet,
} from "#platform/mailroom/pump/machine/selectors.ts";
import type { DeliveryReceiptSchema } from "#platform/mailroom/pump/protocol.ts";
import {
  bindPumpDesk,
  newPumpRegistry,
} from "#platform/mailroom/pump/runtime.ts";
import { submitOnPump } from "#platform/mailroom/pump/submit.ts";
import type { RequestId } from "#platform/mailroom/reply-channel.ts";
import {
  AskTimedOut,
  MailroomClosed,
  WriterStopped,
} from "#platform/mailroom/request-failures.ts";

export interface FamilySpec<TLogic extends AnyActorLogic, K, HE, HR> {
  readonly claim: (key: K) => ClaimKey;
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
  readonly cancel: (requestId: RequestId) => EventFromLogic<TLogic>;
  readonly stale?: (
    key: K,
    actor: EffectActor<TLogic>
  ) => Effect.Effect<Option.Option<EventFromLogic<TLogic>>>;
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

const commandPathBindings = <TLogic extends AnyActorLogic, K, HE>(
  claim: (key: K) => ClaimKey,
  idle: (actor: EffectActor<TLogic>) => Effect.Effect<void>,
  runtime: ActivationRuntime,
  submit: ReturnType<typeof submitOnPump<TLogic, K, HE>>
) =>
  ({
    bounded: withDeadline(claim),
    claim,
    idle,
    liveActor,
    runtime,
    submit,
  }) as const;

export type CommandPaths<TLogic extends AnyActorLogic, K, HE> = ReturnType<
  typeof commandPathBindings<TLogic, K, HE>
>;

const start =
  <TLogic extends AnyActorLogic, K, HE, HR>(
    state: FamilyLifecycle<TLogic, K, HE, HR>
  ) =>
  (key: K, claim: ClaimKey) =>
    Effect.gen(function* started() {
      const { pumps, runtime, services, spec } = state;
      const { root } = runtime;
      const scope = yield* Scope.fork(root, "sequential");
      const resource = yield* Scope.fork(scope, "sequential");

      const handle = newPumpHandle<TLogic, K, HE>(
        key,
        claim,
        resource,
        spec.running
      );

      pumps.install(claim, handle);

      const pump = yield* createEffectActor(pumpMachine).pipe(
        Effect.provideService(
          PumpDesk,
          bindPumpDesk(handle, runtime, Effect.provideContext(services), spec)
        ),
        Effect.provideService(Scope.Scope, scope)
      );

      yield* Ref.set(handle.pump, Option.some(pump));

      yield* snapshots(pump).pipe(
        Stream.runDrain,
        warnUnlessInterrupted(`the pump for ${claim} failed`),
        Effect.ensuring(
          Scope.close(scope, Exit.void).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                pumps.remove(claim, handle);
              }).pipe(Effect.andThen(Deferred.succeed(handle.stopped, true)))
            )
          )
        ),
        Effect.forkIn(root, { startImmediately: true })
      );

      return handle;
    }).pipe(Effect.uninterruptible);

const isQuiet =
  <TLogic extends AnyActorLogic, K, HE>(
    pumps: Pumps<TLogic, K, HE>,
    quiet: (actor: EffectActor<TLogic>) => boolean
  ) =>
  () =>
    pumps.values().every((handle) =>
      Option.exists(Ref.getUnsafe(handle.pump), (pump) =>
        isPumpQuiet(pump, () =>
          Option.match(liveActor(handle), {
            onNone: () => true,
            onSome: quiet,
          })
        )
      )
    );

const drainFamily = <TLogic extends AnyActorLogic, K, HE>(
  pumps: Pumps<TLogic, K, HE>
) =>
  Effect.suspend(() => {
    const running = pumps
      .values()
      .filter((handle) => !Deferred.isDoneUnsafe(handle.stopped));

    return Effect.forEach(
      running,
      (handle) => {
        send(handle, { type: "CLOSE" });

        return Deferred.await(handle.stopped);
      },
      { concurrency: "unbounded", discard: true }
    ).pipe(Effect.as(running.length > 0));
  }).pipe(Effect.repeat({ while: (hadWork) => hadWork }), Effect.asVoid);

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

        if (found && Option.exists(Ref.getUnsafe(found.pump), acceptsEntries)) {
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
        Effect.fromOption(
          liveActor(handle),
          () => new WriterStopped({ key: handle.claim })
        )
      )
    );

  return {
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
      yield* registration.registerFamily(
        drainFamily(pumps),
        isQuiet(pumps, spec.quiet)
      );

      const submit = submitOnPump(
        pumpFor({ locks, pumps, runtime, services, spec }),
        registration.counted
      );

      const paths = commandPaths(
        commandPathBindings(spec.claim, spec.idle, runtime, submit)
      );

      const local = localFamily(pumps, spec.claim);

      return {
        ...paths,
        ...local,
        ...observations(runtime, spec.claim, submit),
      };
    });
