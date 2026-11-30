import { deadLetters, sendAndAwait, snapshots } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Cause, Effect, Option, Ref, Scope, Stream } from "effect";
import type { Context } from "effect";
import type { AnyActorLogic } from "xstate";

import { ClaimHolder, ClaimResultSchema } from "../claims.ts";
import type { ClaimKey } from "../claims.ts";
import type { ActivationRuntime } from "../mailroom.ts";
import { CLOSE_DEADLINE, FLUSH_DEADLINE } from "../mailroom/deadlines.ts";
import { inspection } from "../mailroom/inspect.ts";
import type { FamilySpec } from "../mailroom/keyed-actor-family.ts";
import {
  ClaimContested,
  MailroomClosed,
} from "../mailroom/request-failures.ts";
import type { MailroomError } from "../mailroom/request-failures.ts";
import {
  awaitAnswer,
  cancelCommand,
  offerEnvelope,
  refreshWriter,
  settleEnvelopes,
} from "./delivery.ts";
import { PumpDesk } from "./desk.ts";
import { sendToPump, withActor } from "./handle.ts";
import type { PumpHandle } from "./handle.ts";
import { ClaimAttempt } from "./protocol.ts";
import { closeClaimedWriter } from "./release.ts";

const watchPublishedWriter = <Logic extends AnyActorLogic>(
  actor: EffectActor<Logic>,
  claim: ClaimKey,
  resource: Scope.Closeable,
  deadLetterCount: Ref.Ref<number>,
  ended: () => void
) =>
  Effect.gen(function* watchWriter() {
    yield* deadLetters(actor).pipe(
      Stream.runForEach((rejection) =>
        Ref.update(deadLetterCount, (n) => n + 1).pipe(
          Effect.andThen(
            Effect.sync(() => {
              inspection().deadLetters += 1;
            })
          ),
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

export interface PumpBindings<TLogic extends AnyActorLogic, K, HE, HR> {
  readonly handle: PumpHandle<TLogic, K, HE>;
  readonly spec: FamilySpec<TLogic, K, HE, HR>;
  readonly services: Context.Context<Exclude<HR, Scope.Scope>>;
  readonly runtime: ActivationRuntime;
  readonly stepDown: (claim: ClaimKey, holder: string) => Effect.Effect<void>;
  readonly forget: () => void;
  readonly liveActor: (
    handle: PumpHandle<TLogic, K, HE>
  ) => Option.Option<EffectActor<TLogic>>;
  readonly idle: (actor: EffectActor<TLogic>) => Effect.Effect<void>;
}

const failHydration = <TLogic extends AnyActorLogic, K, HE>(
  handle: PumpHandle<TLogic, K, HE>,
  failure: HE | MailroomError
) =>
  Effect.sync(() => {
    handle.failure = Option.some(Cause.fail(failure));
  });

const takeClaim = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>,
  token: string
) => {
  const { handle, runtime, stepDown } = bindings;
  const { claim } = handle;
  const { claims, epoch, refusing, run } = runtime;
  const thunk = () => run(stepDown(claim, handle.holder));

  return Effect.gen(function* attempt() {
    if (yield* refusing) {
      yield* failHydration(handle, new MailroomClosed({ key: claim }));

      return ClaimAttempt.ActivationRefused;
    }

    const result = yield* claims.claim(
      claim,
      ClaimHolder.make({ epoch, holder: token }),
      thunk
    );

    return yield* ClaimResultSchema.match(result, {
      Fenced: () =>
        failHydration(handle, new MailroomClosed({ key: claim })).pipe(
          Effect.as(ClaimAttempt.ActivationRefused)
        ),
      Granted: () =>
        Effect.sync(() => {
          handle.failure = Option.none();

          return ClaimAttempt.ClaimTaken;
        }),
      HeldBy: (held) =>
        failHydration(
          handle,
          new ClaimContested({ holder: held.holder, key: claim })
        ).pipe(Effect.as(ClaimAttempt.AlreadyHeld)),
    });
  });
};

const flushWriter = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>,
  flush: boolean
) => {
  const { handle, spec } = bindings;
  const useWriter = withActor(handle);

  return useWriter(
    () => Effect.void,
    (actor) => {
      const { yielding } = spec;

      if (!flush || !yielding || !spec.running(actor)) {
        return Effect.void;
      }

      const sendYieldingAndAwaitActorEnd = sendAndAwait(actor, yielding()).pipe(
        Effect.ignore,
        Effect.andThen(snapshots(actor).pipe(Stream.runDrain))
      );

      return sendYieldingAndAwaitActorEnd.pipe(
        Effect.timeoutOption(FLUSH_DEADLINE),
        Effect.asVoid
      );
    }
  );
};

const hydrateWriter = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>,
  token: string
) => {
  const { handle, runtime, services, spec } = bindings;
  const { claim } = handle;
  const { claims, deadLetterCount, refusing } = runtime;

  return Effect.gen(function* hydrate() {
    const actor = yield* spec
      .hydrate(handle.key)
      .pipe(
        Effect.provideService(Scope.Scope, handle.resource),
        Effect.provideContext(services)
      );

    const kept = yield* claims.holderOf(claim);

    if (yield* refusing) {
      yield* failHydration(handle, new MailroomClosed({ key: claim }));

      return false;
    }

    if (kept?.holder !== token) {
      yield* failHydration(
        handle,
        new ClaimContested({ holder: kept?.holder ?? "", key: claim })
      );

      return false;
    }

    handle.aggregate = Option.some(actor);

    yield* watchPublishedWriter(
      actor,
      claim,
      handle.resource,
      deadLetterCount,
      () => {
        sendToPump(handle.pump, { type: "END" });
      }
    );

    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        handle.failure = Option.some(cause);

        return false;
      })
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
  bindings: PumpBindings<TLogic, K, HE, HR>,
  token: string
) => {
  const { forget, handle, runtime } = bindings;
  const { claim } = handle;
  const { bulletin, claims } = runtime;

  return closeClaimedWriter(
    handle.resource,
    claims.release(claim, token),
    bulletin.announce(claim),
    forget,
    handle.stopped
  );
};

const awaitHandover = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>
) => {
  const { handle, runtime } = bindings;
  const { claim } = handle;
  const { claims } = runtime;

  return claims
    .requestHandover(claim)
    .pipe(Effect.timeoutOption(CLOSE_DEADLINE), Effect.asVoid);
};

export const bindPumpDesk = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>
) =>
  PumpDesk.of({
    answer: (id) => awaitAnswer(bindings, id),
    attempt: (token) => takeClaim(bindings, token),
    cancel: (id) => cancelCommand(bindings, id),
    flush: (flush) => flushWriter(bindings, flush),
    fresh: (id) => refreshWriter(bindings, id),
    hydrate: (token) => hydrateWriter(bindings, token),
    idle: (capped) => awaitIdleWriter(bindings, capped),
    offer: (id) => offerEnvelope(bindings, id),
    settle: (ids, outcome) => settleEnvelopes(bindings, ids, outcome),
    stop: (token) => stopWriter(bindings, token),
    wait: () => awaitHandover(bindings),
  });
