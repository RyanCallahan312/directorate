import type { EffectActor } from "@xstate/effect";
import { DateTime, Deferred, Duration, Effect, Exit, Option } from "effect";
import type { AnyActorLogic, EventFromLogic } from "xstate";

import type { ClaimKey } from "../claims.ts";
import type { ActivationRuntime } from "../mailroom.ts";
import type { PumpHandle } from "../pump/handle.ts";
import type { submitOnPump } from "../pump/submit.ts";
import type { Channel, RequestId } from "../reply-channel.ts";
import { TOOL_DEADLINE } from "./deadlines.ts";
import { withPostCallback } from "./posted-work.ts";
import { MailroomClosed } from "./request-failures.ts";
import type { AskTimedOut, MailroomError } from "./request-failures.ts";

/**
 * Sends the command `event(requestId)` to the key's actor and waits for its answer on `channel`, FIFO with the
 * key's other commands, within the channel's deadline (queueing included). Interrupting the caller sends the
 * family's cancel; a commit in flight still finishes before the key's next command. The caller has its answer as
 * soon as it is given: waiting for the actor to be idle again is the Pump's, not the caller's.
 */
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

    // What the command set going after its answer (a filing's epilogue) settles before the caller reads on,
    // within what is left of its deadline; the Pump's own wait, not this one, holds the key's next command.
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

/**
 * Queues the command `event(requestId)` on the key's Pump, FIFO with its other commands, and hands it to the
 * activation: from now on the command is the Pump's and the activation's, never its caller's, so a caller that
 * stops waiting (a hook at its deadline) neither withdraws nor orphans it. It is served in its turn within the
 * channel's deadline (queueing included), moved to a fresh Pump if the one it queued on stops first, and `then`
 * hears how it ended, on the same fiber: its answer, or why it never got one (the activation closed or stood down
 * before it ran, its writer stopped, or it ran out of time), so its owner can mark what it carried owed. That
 * fiber runs in the activation's root scope, which closes only after every Pump has stopped and every posted
 * command was heard (that wait is capped at CLOSE_DEADLINE: one still unheard then is interrupted as the root
 * closes, and `then` hears the interruption): nothing of it outlives the activation, and none goes unheard.
 * `settled`: the command's outcome, for a caller that waits on it.
 */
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
      Effect.ensuring(channel.forget(requestId)),
      Effect.flatten
    );

    // A closing activation's root scope may be gone: refused now, the owner hears it at once.
    if (yield* refusing) {
      const closed = new MailroomClosed({ key: claim(key) });

      yield* channel.forget(requestId);
      yield* then(Exit.fail(closed));

      const afterHandled = Effect.fail(closed);

      return { afterHandled, settled: afterHandled };
    }

    const { afterHandled } = yield* postedWork.own(delivered);

    return { afterHandled, settled: afterHandled };
  });
};

/**
 * Sends `event` to the key's actor, FIFO with its commands, without waiting for any answer; claiming,
 * hydrating, and queueing wait at most a tool's deadline.
 */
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
