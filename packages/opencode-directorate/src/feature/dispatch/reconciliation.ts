import { DateTime, Effect, Option } from "effect";

import type { SessionId } from "../../platform/host-id.ts";
import {
  activity,
  Host,
  idleAt,
  isIdle,
  isOrphaned,
  isRunning,
  isSucceeded,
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
  const act = info ? yield* activity(host, info) : undefined;

  const messages =
    act && isIdle(act.state)
      ? yield* readHistory(host, act.session.id)
      : before;

  if (
    Option.isNone(messages) ||
    !info ||
    !act ||
    isRunning(act.state) ||
    (isOrphaned(act.state) && !act.session.time.busy)
  ) {
    return;
  }

  const idle = idleAt(act);
  const completed = Option.isSome(idle) && isSucceeded(act.session.outcome);

  const endedAt = Option.isSome(idle)
    ? DateTime.makeUnsafe(idle.value)
    : yield* DateTime.now;

  return { act, completed, endedAt, messages: messages.value };
});

export const settleChildren = Effect.fn("Directorate.settleChildren")(
  function* settleChildren(seal: Seal) {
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

      yield* door.mutate(seal.id, BackgroundWrite.make({}), ({ seal: s }) =>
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
                orphaned: isOrphaned(ending.act.state),
                read: sighted(ending.act.session, ending.messages),
              }
            ),
          };
        })
      );
    }
  }
);
