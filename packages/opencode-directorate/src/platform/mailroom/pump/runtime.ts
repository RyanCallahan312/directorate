import { deadLetters, snapshots } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import {
  Cause,
  Effect,
  Exit,
  MutableHashMap,
  Option,
  Ref,
  Scope,
  Stream,
} from "effect";
import type { AnyActorLogic } from "xstate";

import { ClaimResultSchema } from "#platform/claims.ts";
import type { ClaimKey } from "#platform/claims/claim-key.ts";
import type { ActivationRuntime } from "#platform/mailroom/activation-runtime.ts";
import { CLOSE_DEADLINE } from "#platform/mailroom/deadlines.ts";
import { recordDeadLetter } from "#platform/mailroom/inspect.ts";
import type { FamilySpec } from "#platform/mailroom/keyed-actor-family.ts";
import {
  awaitAnswer,
  cancelCommand,
  offerEnvelope,
  refreshWriter,
  settleEnvelopes,
} from "#platform/mailroom/pump/delivery.ts";
import { liveActor, send, withActor } from "#platform/mailroom/pump/handle.ts";
import type { PumpHandle } from "#platform/mailroom/pump/handle.ts";
import { ClaimAttempt } from "#platform/mailroom/pump/protocol.ts";
import type { Settled } from "#platform/mailroom/pump/protocol.ts";
import type { RequestId } from "#platform/mailroom/reply-channel.ts";
import {
  ClaimContested,
  MailroomClosed,
} from "#platform/mailroom/request-failures.ts";
import type { MailroomError } from "#platform/mailroom/request-failures.ts";

export const newPumpRegistry = <Handle>() => {
  const pumps = MutableHashMap.empty<ClaimKey, Handle>();

  const get = (key: ClaimKey) =>
    Option.getOrUndefined(MutableHashMap.get(pumps, key));

  return {
    get,
    install: (key: ClaimKey, handle: Handle) => {
      MutableHashMap.set(pumps, key, handle);
    },
    remove: (key: ClaimKey, handle: Handle) => {
      if (get(key) === handle) {
        MutableHashMap.remove(pumps, key);
      }
    },
    values: () => [...MutableHashMap.values(pumps)],
  };
};

const watchPublishedWriter = Effect.fnUntraced(function* watchPublishedWriter<
  Logic extends AnyActorLogic,
>(
  actor: EffectActor<Logic>,
  claim: ClaimKey,
  resource: Scope.Closeable,
  deadLetterCount: Ref.Ref<number>,
  ended: () => void
) {
  yield* deadLetters(actor).pipe(
    Stream.runForEach((rejection) =>
      Ref.update(deadLetterCount, (n) => n + 1).pipe(
        Effect.andThen(recordDeadLetter),
        Effect.andThen(
          Effect.logWarning(
            `[directorate] ${claim}: dead letter ${rejection.event.type} (${rejection.reason})`
          )
        )
      )
    ),
    Effect.forkIn(resource)
  );

  yield* snapshots(actor).pipe(
    Stream.runDrain,
    Effect.andThen(
      Effect.sync(() => {
        ended();
      })
    ),
    Effect.forkIn(resource)
  );
});

const pumpBindings = <TLogic extends AnyActorLogic, K, HE, HR>(
  handle: PumpHandle<TLogic, K, HE>,
  runtime: ActivationRuntime,
  provide: ReturnType<typeof Effect.provideContext<Exclude<HR, Scope.Scope>>>,
  spec: FamilySpec<TLogic, K, HE, HR>
) => ({ handle, idle: spec.idle, liveActor, runtime, provide, spec }) as const;

export type PumpBindings<TLogic extends AnyActorLogic, K, HE, HR> = ReturnType<
  typeof pumpBindings<TLogic, K, HE, HR>
>;

const failHydration = <TLogic extends AnyActorLogic, K, HE>(
  handle: PumpHandle<TLogic, K, HE>,
  failure: HE | MailroomError
) => Ref.set(handle.failure, Option.some(Cause.fail(failure)));

const takeClaim = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>
) => {
  const { handle, runtime } = bindings;
  const { claim, resource } = handle;
  const { bulletin, claims, epoch, refusing } = runtime;

  return Effect.gen(function* attempt() {
    if (yield* refusing) {
      yield* failHydration(handle, new MailroomClosed({ key: claim }));

      return ClaimAttempt.Fenced;
    }

    const result = yield* claims.claim(claim, epoch);

    return yield* ClaimResultSchema.match(result, {
      Fenced: () =>
        failHydration(handle, new MailroomClosed({ key: claim })).pipe(
          Effect.as(ClaimAttempt.Fenced)
        ),
      Granted: () =>
        Scope.addFinalizer(
          resource,
          claims
            .release(claim, epoch)
            .pipe(
              Effect.flatMap((released) =>
                released ? bulletin.announce(claim) : Effect.void
              )
            )
        ).pipe(Effect.as(ClaimAttempt.Granted)),
      HeldBy: (held) =>
        failHydration(
          handle,
          new ClaimContested({ holder: held.holder, key: claim })
        ).pipe(Effect.as(ClaimAttempt.AlreadyHeld)),
    });
  }).pipe(Effect.uninterruptible);
};

const hydrateWriter = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>
) => {
  const { handle, runtime, provide, spec } = bindings;
  const { claim } = handle;
  const { claims, deadLetterCount, epoch, refusing } = runtime;

  return Effect.gen(function* hydrate() {
    yield* claims.hold(claim).pipe(Scope.provide(handle.resource));

    const actor = yield* spec
      .hydrate(handle.key)
      .pipe(Effect.provideService(Scope.Scope, handle.resource), provide);

    const kept = yield* claims.holderOf(claim);

    if (yield* refusing) {
      yield* failHydration(handle, new MailroomClosed({ key: claim }));

      return false;
    }

    if (kept?.holder !== epoch) {
      yield* failHydration(
        handle,
        new ClaimContested(
          kept === undefined
            ? { key: claim }
            : { holder: kept.holder, key: claim }
        )
      );

      return false;
    }

    yield* Ref.set(handle.aggregate, Option.some(actor));

    yield* watchPublishedWriter(
      actor,
      claim,
      handle.resource,
      deadLetterCount,
      () => {
        send(handle, { type: "END" });
      }
    );

    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(
            Cause.fromReasons<never>(
              cause.reasons.filter(Cause.isInterruptReason)
            )
          )
        : Ref.set(handle.failure, Option.some(cause)).pipe(Effect.as(false))
    )
  );
};

const awaitIdleWriter = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>,
  capped: boolean
) => {
  const { handle, idle } = bindings;
  const useWriter = withActor(handle);

  return useWriter(
    () => Effect.void,
    (actor) =>
      capped
        ? idle(actor).pipe(Effect.timeoutOption(CLOSE_DEADLINE), Effect.asVoid)
        : idle(actor)
  );
};

const stopWriter = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>
) => Scope.close(bindings.handle.resource, Exit.void);

export const bindPumpDesk = <TLogic extends AnyActorLogic, K, HE, HR>(
  handle: PumpHandle<TLogic, K, HE>,
  runtime: ActivationRuntime,
  provide: ReturnType<typeof Effect.provideContext<Exclude<HR, Scope.Scope>>>,
  spec: FamilySpec<TLogic, K, HE, HR>
) => {
  const bindings = pumpBindings(handle, runtime, provide, spec);

  return {
    answer: (id: RequestId) => awaitAnswer(bindings, id),
    attempt: takeClaim(bindings),
    cancel: (id: RequestId) => cancelCommand(bindings, id),
    fresh: (id: RequestId) => refreshWriter(bindings, id),
    hydrate: hydrateWriter(bindings),
    idle: (capped: boolean) => awaitIdleWriter(bindings, capped),
    offer: (id: RequestId) => offerEnvelope(bindings, id),
    settle: (ids: readonly RequestId[], outcome: Settled) =>
      settleEnvelopes(bindings, ids, outcome),
    stop: stopWriter(bindings),
  };
};
