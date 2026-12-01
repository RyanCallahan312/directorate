import { Duration, Effect, Match, Result, Schema } from "effect";

import type { SessionEvent } from "../../../feature/dispatch/dispatch.ts";
import { SessionIdSchema } from "../../../platform/host-id.ts";
import type { MessageId, SessionId } from "../../../platform/host-id.ts";
import {
  HOOK_DEADLINE,
  hostLocationKey,
  isShutdown,
  isUserStop,
} from "../../../platform/platform.ts";
import type { RequestId } from "../../../platform/platform.ts";
import type { ShipReplies } from "../desk.ts";
import { inboxKind } from "../evidence.ts";
import type { ShipStore } from "../storage.ts";
import { isUnheard } from "./writers.ts";
import type { ShipEvent, ShipWriters } from "./writers.ts";

export class ShipEventUnheard extends Schema.TaggedError<
  ShipEventUnheard,
  { readonly brand: unique symbol }
>()("ShipEventUnheard", { session: SessionIdSchema }) {
  override get message() {
    return `The ship in ${this.session} did not take a host event within ${Duration.format(HOOK_DEADLINE)}; it reconciles from the host's record.`;
  }
}

const hostAdmission = (
  {
    deliver,
    runsHere,
    wanted,
  }: Pick<ShipWriters, "deliver" | "runsHere" | "wanted">,
  peek: ShipStore["Service"]["peek"],
  hooks: ShipReplies["Service"]["hooks"]
) => {
  const admitEvent = (
    sessionID: SessionId,
    event: (requestId: RequestId) => ShipEvent
  ) =>
    Effect.gen(function* ensureEventAdmitted() {
      const outcome = yield* deliver(hooks, sessionID, event);

      if (Result.isFailure(outcome) && isUnheard(outcome.failure)) {
        return yield* new ShipEventUnheard({ session: sessionID });
      }
    });

  return {
    deleted: (sessionID: SessionId) =>
      Effect.gen(function* deleteKnownShip() {
        if (
          (yield* runsHere(sessionID)) ||
          (yield* peek(sessionID)) !== undefined
        ) {
          yield* admitEvent(sessionID, (requestId) => ({
            requestId,
            type: "DELETED" as const,
          }));
        }
      }),
    tell: (sessionID: SessionId, event: (requestId: RequestId) => ShipEvent) =>
      Effect.gen(function* tellOwnedShip() {
        if (yield* wanted(sessionID)) {
          yield* admitEvent(sessionID, event);
        }
      }),
  };
};

const terminal =
  (at: SessionEvent["created"], reason?: string) => (requestId: RequestId) => ({
    at,
    reason,
    requestId,
    type: "TERMINAL" as const,
  });

const inboxSettled =
  (at: SessionEvent["created"], id: MessageId, delivered: boolean) =>
  (requestId: RequestId) => ({
    at,
    delivered,
    id,
    requestId,
    type: "SETTLED" as const,
  });

export const routeHostEvents = (
  writers: Parameters<typeof hostAdmission>[0],
  { location, peek }: Pick<ShipStore["Service"], "location" | "peek">,
  hooks: Parameters<typeof hostAdmission>[2]
) => {
  const { deleted, tell } = hostAdmission(writers, peek, hooks);

  return Match.type<SessionEvent>().pipe(
    Match.discriminatorsExhaustive("type")({
      "session.created": () => Effect.void,
      "session.deleted": ({ data }) => deleted(data.sessionID),
      "session.execution.failed": ({ created, data }) =>
        tell(
          data.sessionID,
          terminal(created, `The session failed: ${data.error.message}`)
        ),
      "session.execution.interrupted": ({ created, data }) =>
        isShutdown(data.reason)
          ? Effect.void
          : tell(
              data.sessionID,
              terminal(
                created,
                isUserStop(data.reason)
                  ? "Interrupted by the user."
                  : `The session was interrupted (${data.reason}).`
              )
            ),
      "session.execution.succeeded": ({ created, data }) =>
        tell(data.sessionID, terminal(created)),
      "session.idle": () => Effect.void,
      "session.inbox.cancelled": ({ created, data }) =>
        tell(data.sessionID, inboxSettled(created, data.inboxID, false)),
      "session.inbox.delivered": ({ created, data }) =>
        tell(data.sessionID, inboxSettled(created, data.inboxID, true)),
      "session.inbox.enqueued": ({ data }) =>
        tell(data.sessionID, (requestId) => ({
          id: data.inboxID,
          kind: inboxKind(data.item),
          requestId,
          type: "ENQUEUED" as const,
        })),
      "session.moved": ({ data }) =>
        hostLocationKey(data.location) === location
          ? Effect.void
          : tell(data.sessionID, (requestId) => ({
              requestId,
              type: "MOVED" as const,
            })),
    })
  );
};
