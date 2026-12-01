import { DateTime, Effect, Option } from "effect";

import type { SessionId } from "../../platform/host-id.ts";
import {
  Host,
  hostSessionIdleAt,
  isHostOutcomeSucceeded,
  isHostSessionIdle,
  isHostSessionOrphaned,
  isHostSessionRunning,
  readHostSessionActivity,
} from "../../platform/platform.ts";
import type { Seal } from "../../seal/record.ts";
import {
  BackgroundWrite,
  ReviewDoor,
  SessionRouting,
} from "../../seal/seal.ts";
import { outstandingDispatches, perSession } from "./lifecycle.ts";
import { reconciled, sighted } from "./settlement.ts";

const readHistory = (host: Host["Service"], sessionID: SessionId) =>
  host.session
    .context({ sessionID })
    .pipe(Effect.asSome, Effect.orElseSucceed(Option.none));

const observeEnding = Effect.fnUntraced(function* observeEnding(
  host: Host["Service"],
  routing: SessionRouting["Service"],
  session: SessionId
) {
  const before = yield* readHistory(host, session);

  const info = Option.isSome(before) ? yield* routing.info(session) : undefined;
  const act = info ? yield* readHostSessionActivity(host, info) : undefined;

  const messages =
    act && isHostSessionIdle(act)
      ? yield* readHistory(host, act.session.id)
      : before;

  if (
    Option.isNone(messages) ||
    !info ||
    !act ||
    isHostSessionRunning(act) ||
    (isHostSessionOrphaned(act) && !act.session.time.busy)
  ) {
    return;
  }

  const idle = hostSessionIdleAt(act);

  const completed =
    Option.isSome(idle) && isHostOutcomeSucceeded(act.session.outcome);

  const endedAt = Option.isSome(idle) ? idle.value : yield* DateTime.now;

  return { act, completed, endedAt, messages: messages.value };
});

export const settleChildren = Effect.fn("Directorate.settleChildren")(
  function* settleChildren(seal: Seal, matchedId = seal.id) {
    const host = yield* Host;
    const routing = yield* SessionRouting;
    const door = yield* ReviewDoor;

    for (const { session } of perSession(outstandingDispatches(seal))) {
      if (!session) {
        continue;
      }

      const ending = yield* observeEnding(host, routing, session);

      if (!ending) {
        continue;
      }

      yield* door.mutate(matchedId, BackgroundWrite.make({}), ({ seal: s }) =>
        Effect.gen(function* reconcile() {
          const later = yield* readHistory(host, session);
          const now = yield* routing.info(session);

          return {
            out: undefined,
            seal: reconciled(
              s,
              session,
              ending.messages,
              ending.completed ? "completed" : "failed",
              ending.endedAt,
              {
                again:
                  now && Option.isSome(later)
                    ? sighted(now, later.value)
                    : undefined,
                orphaned: isHostSessionOrphaned(ending.act),
                read: sighted(ending.act.session, ending.messages),
              }
            ),
          };
        })
      );
    }
  }
);
