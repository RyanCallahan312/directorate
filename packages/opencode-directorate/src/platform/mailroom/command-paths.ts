import { DateTime, Deferred, Duration, Effect, Exit, Option } from "effect";
import type { AnyActorLogic, EventFromLogic } from "xstate";

import { TOOL_DEADLINE } from "#platform/mailroom/deadlines.ts";
import type { CommandPaths } from "#platform/mailroom/keyed-actor-family.ts";
import { withPostCallback } from "#platform/mailroom/posted-work.ts";
import type { Channel, RequestId } from "#platform/mailroom/reply-channel.ts";
import { MailroomClosed } from "#platform/mailroom/request-failures.ts";
import type { MailroomError } from "#platform/mailroom/request-failures.ts";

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
