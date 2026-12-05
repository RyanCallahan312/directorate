import { Deferred } from "effect";
import type { Effect, Option } from "effect";

import type { KindSchema, Settled } from "#platform/mailroom/pump/protocol.ts";
import type { RequestId } from "#platform/mailroom/reply-channel.ts";
import type { MailroomError } from "#platform/mailroom/request-failures.ts";

export const envelopeOf = <Event, E>(
  kind: typeof KindSchema.Type,
  event: () => Option.Option<Event>,
  replied: Effect.Effect<boolean>,
  reply: Effect.Effect<void>
) => ({
  done: Deferred.makeUnsafe<Settled, E | MailroomError>(),
  event,
  kind,
  replied,
  reply,
});

export const newEnvelopeTable = <Event, E>() => {
  const envelopes = new Map<
    RequestId,
    ReturnType<typeof envelopeOf<Event, E>>
  >();

  return {
    get: (id: RequestId) => envelopes.get(id),
    has: (id: RequestId) => envelopes.has(id),
    set: (id: RequestId, body: ReturnType<typeof envelopeOf<Event, E>>) => {
      envelopes.set(id, body);
    },
    take: (id: RequestId) => {
      const body = envelopes.get(id);
      envelopes.delete(id);

      return body;
    },
  };
};
