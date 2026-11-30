import { Deferred, Effect, Schema } from "effect";
import type { Duration, Exit } from "effect";

export const RequestIdSchema = Schema.String.pipe(Schema.brand("RequestId"));

export type RequestId = typeof RequestIdSchema.Type;

export const channelOf = <A, E>(deadline: Duration.Input) => {
  const replyChannel = new Map<RequestId, Deferred.Deferred<Exit.Exit<A, E>>>();

  return {
    deadline,
    forget: (requestId: RequestId) =>
      Effect.sync(() => {
        replyChannel.delete(requestId);
      }),
    open: (requestId: RequestId) =>
      Effect.tap(Deferred.make<Exit.Exit<A, E>>(), (reply) =>
        Effect.sync(() => {
          replyChannel.set(requestId, reply);
        })
      ),
    reply: (requestId: RequestId, exit: Exit.Exit<A, E>) =>
      Effect.suspend(() => {
        const reply = replyChannel.get(requestId);

        return reply ? Deferred.succeed(reply, exit) : Effect.succeed(false);
      }),
  };
};

export type Channel<A, E> = ReturnType<typeof channelOf<A, E>>;
