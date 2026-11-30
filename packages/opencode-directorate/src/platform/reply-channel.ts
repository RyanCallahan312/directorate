import { Deferred, Effect, Schema } from "effect";
import type { Duration, Exit } from "effect";

/** One command's id, unique in the process: the epoch of the activation that asked, and a count. */
export const RequestIdSchema = Schema.String.pipe(Schema.brand("RequestId"));

export type RequestId = typeof RequestIdSchema.Type;

/** A typed reply table: who waits for which command's answer, and how long a command may take. */
export const channelOf = <A, E>(deadline: Duration.Input) => {
  /** Each answer is held as an Exit, so the Mailroom's own failures never mix with the command's. */
  const replyChannel = new Map<RequestId, Deferred.Deferred<Exit.Exit<A, E>>>();

  return {
    deadline,
    /** Stops waiting for `requestId`'s answer. */
    forget: (requestId: RequestId) =>
      Effect.sync(() => {
        replyChannel.delete(requestId);
      }),
    /** Waits for `requestId`'s answer from now on. */
    open: (requestId: RequestId) =>
      Effect.tap(Deferred.make<Exit.Exit<A, E>>(), (reply) =>
        Effect.sync(() => {
          replyChannel.set(requestId, reply);
        })
      ),
    /**
     * Answers `requestId`: true if its caller still waits. Called once by the effect doing the command's work, in the
     * same uninterruptible region as the write it adopts; an answer after a timeout or cancel is dropped.
     */
    reply: (requestId: RequestId, exit: Exit.Exit<A, E>) =>
      Effect.suspend(() => {
        const reply = replyChannel.get(requestId);

        return reply ? Deferred.succeed(reply, exit) : Effect.succeed(false);
      }),
  };
};

/** A reply channel: the answers of one kind of command, typed `A` on success and `E` on failure. */
export type Channel<A, E> = ReturnType<typeof channelOf<A, E>>;
