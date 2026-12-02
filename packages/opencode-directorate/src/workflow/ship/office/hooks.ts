import type {
  SessionContext,
  SessionIdle,
} from "@opencode/plugin/effect/session";
import { Effect, Option, Result, Schema } from "effect";

import { warnUnlessInterrupted } from "../../../platform/error.ts";
import { MessageIdSchema } from "../../../platform/host-id.ts";
import type { SessionId } from "../../../platform/host-id.ts";
import {
  beforeHookDeadline,
  pastHookDeadline,
} from "../../../platform/platform.ts";
import { currentEpochMillis } from "../../../platform/stored.ts";
import type { ShipReplies } from "../desk.ts";
import { isSubagentWork, isUserTurn } from "../evidence.ts";
import { isShipRunning } from "../state.ts";
import type { ShipStore } from "../storage.ts";
import type { ShipWriters } from "./writers.ts";

const asMessageId = Schema.decodeUnknownOption(MessageIdSchema);

const storedOnHook = (
  storage: Pick<ShipStore["Service"], "load">,
  sessionID: SessionId
) =>
  storage.load(sessionID).pipe(beforeHookDeadline(`the ship of ${sessionID}`));

type HookWriters = Pick<ShipWriters, "deliver" | "runsHere">;

export const idleShip =
  (
    { deliver, runsHere }: HookWriters,
    storage: Pick<ShipStore["Service"], "load">,
    hooks: ShipReplies["Service"]["hooks"]
  ) =>
  ({ sessionID, background: runningBackground }: SessionIdle) =>
    Effect.gen(function* observeBackground() {
      const at = yield* currentEpochMillis;

      const runningChildrenSeenAt = Object.fromEntries(
        runningBackground.flatMap((work) =>
          isSubagentWork(work) && work.sessionID === sessionID
            ? [[work.childSessionID, at] as const]
            : []
        )
      );

      const heard =
        Object.keys(runningChildrenSeenAt).length > 0 &&
        ((yield* runsHere(sessionID)) ||
          (yield* storedOnHook(storage, sessionID).pipe(
            Effect.map(({ owned }) => owned),
            pastHookDeadline(false, "the ship reconciles on its own watch")
          )));

      if (heard) {
        yield* deliver(hooks, sessionID, (requestId) => ({
          requestId,
          seen: runningChildrenSeenAt,
          type: "IDLE" as const,
        }));
      }
    }).pipe(warnUnlessInterrupted("ship idle hook failed"));

export const renderShipPlan =
  (
    { deliver, runsHere }: HookWriters,
    storage: Pick<ShipStore["Service"], "load">,
    renders: ShipReplies["Service"]["renders"]
  ) =>
  ({ sessionID, messages }: SessionContext) =>
    Effect.gen(function* gateContinuation() {
      if (!(yield* runsHere(sessionID))) {
        const stored = yield* storedOnHook(storage, sessionID).pipe(
          Effect.asSome,
          pastHookDeadline(
            Option.none<Effect.Success<ReturnType<typeof storage.load>>>(),
            "the request goes without the ship's plan"
          )
        );

        if (Option.isNone(stored)) {
          return;
        }

        const { owned, ship } = stored.value;

        if (!owned || !ship?.plan || !isShipRunning(ship)) {
          return;
        }
      }

      const entries = messages.flatMap((message) =>
        Option.match(asMessageId(message.id), {
          onNone: () => [],
          onSome: (id) => [{ id, userTurn: isUserTurn(message) }],
        })
      );

      const delivery = yield* deliver(renders, sessionID, (requestId) => ({
        entries,
        requestId,
        type: "RENDER_PLAN" as const,
      }));

      const shown = Result.isSuccess(delivery)
        ? delivery.success
        : Option.none();

      if (Option.isNone(shown)) {
        return;
      }

      const index = messages.findIndex(({ id }) => id === shown.value.id);
      const entry = messages[index];

      if (entry && isUserTurn(entry)) {
        messages[index] = {
          ...entry,
          content: [{ text: shown.value.text, type: "text" }],
        };
      }
    }).pipe(warnUnlessInterrupted("could not render ship continuation"));
