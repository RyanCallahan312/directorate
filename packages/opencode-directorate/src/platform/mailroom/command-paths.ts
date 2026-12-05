import type { EffectActor } from "@xstate/effect";
import { DateTime, Deferred, Duration, Effect, Exit, Option } from "effect";
import type { AnyActorLogic, EventFromLogic } from "xstate";

import type { ClaimKey } from "#platform/claims/claim-key.ts";
import type { ActivationRuntime } from "#platform/mailroom.ts";
import { TOOL_DEADLINE } from "#platform/mailroom/deadlines.ts";
import { withPostCallback } from "#platform/mailroom/posted-work.ts";
import type { PumpHandle } from "#platform/mailroom/pump/handle.ts";
import type { submitOnPump } from "#platform/mailroom/pump/submit.ts";
import type { Channel, RequestId } from "#platform/mailroom/reply-channel.ts";
import { MailroomClosed } from "#platform/mailroom/request-failures.ts";
import type {
  AskTimedOut,
  MailroomError,
} from "#platform/mailroom/request-failures.ts";

const ask = <TLogic extends AnyActorLogic, K, HE, A, E>(
  paths: CommandPaths<TLogic, K, HE>,

  channel: Channel<A, E>,
  key: K,
  event: (requestId: RequestId) => EventFromLogic<TLogic>
) => {
  const { bounded, idle, liveActor, runtime, submit } = paths;
  const { nextId } = runtime;

  const requestId = nextId();

  return Effect.gen(function* asked() {
    const started = yield* DateTime.now;
    const reply = yield* channel.open(requestId);

    const [, handle] = yield* bounded(
      submit(
        key,
        "ask",
        () => Option.some(event(requestId)),
        requestId,
        Deferred.isDone(reply),
        Deferred.await(reply).pipe(Effect.asVoid)
      ),
      key,
      requestId,
      channel.deadline
    );

    const answer = yield* Deferred.await(reply);
    const now = yield* DateTime.now;

    const elapsed =
      DateTime.toEpochMillis(now) - DateTime.toEpochMillis(started);

    yield* Option.match(liveActor(handle), {
      onNone: () => Effect.void,
      onSome: (actor) =>
        idle(actor).pipe(
          Effect.timeoutOption(
            Math.max(0, Duration.toMillis(channel.deadline) - elapsed)
          )
        ),
    });

    return yield* answer;
  }).pipe(Effect.ensuring(channel.forget(requestId)));
};

const post = <TLogic extends AnyActorLogic, K, HE, A, E>(
  paths: CommandPaths<TLogic, K, HE>,

  channel: Channel<A, E>,
  key: K,
  event: (requestId: RequestId) => EventFromLogic<TLogic>,
  then: (exit: Exit.Exit<A, E | HE | MailroomError>) => Effect.Effect<void>
) => {
  const { bounded, claim, runtime, submit } = paths;
  const { nextId, postedWork, refusing } = runtime;

  return Effect.gen(function* posted() {
    const requestId = nextId();
    const reply = yield* channel.open(requestId);

    const answer = submit(
      key,
      "ask",
      () => Option.some(event(requestId)),
      requestId,
      Deferred.isDone(reply),
      Deferred.await(reply).pipe(Effect.asVoid)
    ).pipe(
      (effect) => bounded(effect, key, requestId, channel.deadline),
      Effect.andThen(Deferred.await(reply)),
      Effect.flatten
    );

    const delivered = withPostCallback(answer, then).pipe(
      Effect.ensuring(channel.forget(requestId))
    );

    if (yield* refusing) {
      const closed = new MailroomClosed({ key: claim(key) });

      yield* channel.forget(requestId);
      yield* then(Exit.fail(closed));

      return { afterHandled: Effect.fail(closed) };
    }

    return yield* postedWork.own(delivered);
  });
};

const tell = <TLogic extends AnyActorLogic, K, HE>(
  paths: CommandPaths<TLogic, K, HE>,
  key: K,
  event: EventFromLogic<TLogic>
) => {
  const { bounded, runtime, submit } = paths;
  const { nextId } = runtime;

  const requestId = nextId();

  return bounded(
    submit(
      key,
      "tell",
      () => Option.some(event),
      requestId,
      Effect.succeed(true),
      Effect.void
    ).pipe(Effect.asVoid),
    key,
    requestId,
    TOOL_DEADLINE
  );
};

interface CommandPaths<TLogic extends AnyActorLogic, K, HE> {
  readonly claim: (key: K) => ClaimKey;
  readonly runtime: ActivationRuntime;
  readonly submit: ReturnType<typeof submitOnPump<TLogic, K, HE>>;
  readonly liveActor: (
    handle: PumpHandle<TLogic, K, HE>
  ) => Option.Option<EffectActor<TLogic>>;
  readonly idle: (actor: EffectActor<TLogic>) => Effect.Effect<void>;
  readonly bounded: <A, E>(
    effect: Effect.Effect<A, E>,
    key: K,
    id: RequestId,
    deadline: Duration.Input
  ) => Effect.Effect<A, E | AskTimedOut>;
}

export const commandPaths = <TLogic extends AnyActorLogic, K, HE>(
  paths: CommandPaths<TLogic, K, HE>
) => ({
  ask: <A, E>(
    channel: Channel<A, E>,
    key: K,
    event: (requestId: RequestId) => EventFromLogic<TLogic>
  ) => ask(paths, channel, key, event),
  post: <A, E>(
    channel: Channel<A, E>,
    key: K,
    event: (requestId: RequestId) => EventFromLogic<TLogic>,
    then: (exit: Exit.Exit<A, E | HE | MailroomError>) => Effect.Effect<void>
  ) => post(paths, channel, key, event, then),
  tell: (key: K, event: EventFromLogic<TLogic>) => tell(paths, key, event),
});
