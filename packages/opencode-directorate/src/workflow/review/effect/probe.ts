import { createEffectLogic } from "@xstate/effect";
import { DateTime, Effect, Option } from "effect";

import { Liaison } from "../../../feature/agents/agent.ts";
import {
  Host,
  hostLocationKey,
  hostSessionIdleAt,
  isHostOutcomeSucceeded,
  isHostSessionOrphaned,
  readHostSessionActivity,
} from "../../../platform/platform.ts";
import type { EpochMillis } from "../../../platform/stored.ts";
import type { Seal } from "../../../seal/record.ts";
import { SessionMarkers, SessionRouting } from "../../../seal/seal.ts";
import { ProbeOutputSchema, SealInputSchema } from "../protocol.ts";
import { ReviewLoadTime } from "./arming.ts";

export const HOST_READ_TIMEOUT = "10 seconds";

export const boundRecoveryHostRead = Effect.timeoutOption(HOST_READ_TIMEOUT);

export const eligibleForOwnerWake = (
  seal: Seal,
  loadedAt: typeof EpochMillis.Type
) =>
  Liaison.is(seal.owner) &&
  !seal.reportedAt &&
  !seal.halted &&
  seal.ship === undefined &&
  DateTime.toEpochMillis(seal.createdAt) < loadedAt;

export const stalledOwner = Effect.fnUntraced(function* stalledOwner(
  seal: Seal
) {
  const host = yield* Host;
  const routing = yield* SessionRouting;

  const session = seal.ownerSession
    ? yield* routing.info(seal.ownerSession)
    : undefined;

  if (
    !session ||
    hostLocationKey(session.location) !== hostLocationKey(host.location) ||
    !Liaison.is(session.agent) ||
    session.time.archived ||
    session.revert
  ) {
    return;
  }

  const act = yield* readHostSessionActivity(host, session);

  const orphanedOrIdleSinceSeal =
    isHostSessionOrphaned(act) ||
    Option.exists(
      hostSessionIdleAt(act),
      (at) =>
        isHostOutcomeSucceeded(act.session.outcome) &&
        DateTime.toEpochMillis(at) >= DateTime.toEpochMillis(seal.createdAt)
    );

  return orphanedOrIdleSinceSeal ? session.id : undefined;
});

export const probeLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* probeRecordedStalledOwner() {
      const arming = yield* ReviewLoadTime;
      const markers = yield* SessionMarkers;
      const { seal } = input;

      if (!seal || !eligibleForOwnerWake(seal, arming.loadedAt())) {
        return false;
      }

      const sessionID = yield* stalledOwner(seal);

      return (
        sessionID !== undefined &&
        (yield* markers.recordedMarker(sessionID)) === seal.id
      );
    }).pipe(
      boundRecoveryHostRead,
      Effect.map(Option.getOrElse(() => false)),
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `[directorate] could not recover review ${input.id}`,
          cause
        ).pipe(Effect.as(false))
      )
    ),
  schemas: { input: SealInputSchema, output: ProbeOutputSchema },
});
