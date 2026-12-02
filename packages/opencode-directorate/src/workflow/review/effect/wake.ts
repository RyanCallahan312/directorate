import { SessionMessage } from "@opencode/schema/session-message";
import { createEffectLogic } from "@xstate/effect";
import { DateTime, Effect, Fiber, Option } from "effect";

import { ignore } from "../../../platform/error.ts";
import {
  Host,
  isSynthetic,
  Mailroom,
  ProcessIdentity,
} from "../../../platform/platform.ts";
import type { EpochMillis } from "../../../platform/stored.ts";
import type { Seal } from "../../../seal/record.ts";
import type { SealId } from "../../../seal/seal-id.ts";
import { RecoveryWake, ReviewDoor } from "../../../seal/seal.ts";
import type { DoorReview } from "../../../seal/seal.ts";
import { halted, recordWakeAdmitted, Recovery, waking } from "../custody.ts";
import { commitResult } from "../door.ts";
import { behindInnerDoor } from "../inner-door.ts";
import { interruptedReview } from "../interrupted.ts";
import { SealInputSchema, TransactedSchema } from "../protocol.ts";
import { ReviewLoadTime } from "./arming.ts";
import {
  boundRecoveryHostRead,
  eligibleForOwnerWake,
  stalledOwner,
} from "./probe.ts";

export const WAKE_TIMEOUT = "20 seconds";

const readEligibleOwnerHistory = Effect.fnUntraced(
  function* readEligibleOwnerHistory(
    host: Host["Service"],
    current: Seal,
    loadedAt: typeof EpochMillis.Type,
    sessionID: Seal["ownerSession"]
  ) {
    if (
      !sessionID ||
      !eligibleForOwnerWake(current, loadedAt) ||
      current.ownerSession !== sessionID ||
      Option.getOrUndefined(
        yield* stalledOwner(current).pipe(boundRecoveryHostRead)
      ) !== sessionID
    ) {
      return Option.none();
    }

    return yield* host.session
      .context({ sessionID })
      .pipe(boundRecoveryHostRead);
  }
);

const awaitDetachedWakeAdmission = (
  host: Host["Service"],
  mailroom: Mailroom["Service"],
  sealId: SealId,
  recovery: Recovery
) =>
  mailroom
    .detach(
      host.session.synthetic({
        delivery: "queue",
        id: recovery.id,
        sessionID: recovery.ownerSession,
        text: `Continue the existing Directorate review ${sealId} after OpenCode reloaded or restarted. Use its saved coverage, child runs and ledger, and finish with directorate_report. Do not start a new seal or extend the deadline.`,
      })
    )
    .pipe(
      Effect.flatMap(Fiber.join),
      Effect.timeoutOption(WAKE_TIMEOUT),
      Effect.map(Option.isSome),
      Effect.orElseSucceed(() => false)
    );

const recoveryForOwner = (seal: Seal, sessionID: Seal["ownerSession"]) =>
  seal.recovery?.ownerSession === sessionID ? seal.recovery : undefined;

const deliveredWake = (
  messages: readonly SessionMessage.Info[],
  prior: Recovery | undefined
) =>
  prior !== undefined &&
  messages.some((message) => isSynthetic(message) && message.id === prior.id);

const resumeOwner = Effect.fnUntraced(function* resumeOwner(
  review: DoorReview,
  host: Host["Service"],
  mailroom: Mailroom["Service"],
  sealId: SealId,
  sessionID: Seal["ownerSession"],
  loadedAt: typeof EpochMillis.Type,
  pid: number
) {
  const current = review.seal;

  const history = yield* readEligibleOwnerHistory(
    host,
    current,
    loadedAt,
    sessionID
  );

  if (sessionID === undefined || Option.isNone(history)) {
    return { out: undefined };
  }

  const messages = history.value;

  if (interruptedReview(current, messages)) {
    return { out: undefined, seal: halted(current) };
  }

  const prior = recoveryForOwner(current, sessionID);

  const delivered = deliveredWake(messages, prior);

  const queuedOrAdmittedHere =
    prior?.admitted && (!delivered || prior.admittedAtOrAfter(loadedAt));

  if (queuedOrAdmittedHere) {
    return { out: undefined };
  }

  const awaitingAcknowledgement = prior && !prior.admitted;

  if (awaitingAcknowledgement) {
    return delivered
      ? {
          out: undefined,
          seal: recordWakeAdmitted(current, pid, prior, yield* DateTime.now),
        }
      : { out: undefined };
  }

  const recovery = Recovery.make({
    id: SessionMessage.ID.create(),
    ownerSession: sessionID,
  });

  yield* review.checkpoint(waking(current, pid, recovery));

  const admitted = yield* awaitDetachedWakeAdmission(
    host,
    mailroom,
    sealId,
    recovery
  );

  return admitted
    ? {
        out: undefined,
        seal: recordWakeAdmitted(current, pid, recovery, yield* DateTime.now),
      }
    : { out: undefined };
});

const wakeOwner = Effect.fnUntraced(function* wakeOwner(
  sealId: SealId,
  sessionID: Seal["ownerSession"]
) {
  const host = yield* Host;
  const door = yield* ReviewDoor;
  const arming = yield* ReviewLoadTime;
  const mailroom = yield* Mailroom;
  const { pid } = yield* ProcessIdentity;
  const loadedAt = arming.loadedAt();

  yield* door.mutate(sealId, RecoveryWake.make({}), (review) =>
    resumeOwner(review, host, mailroom, sealId, sessionID, loadedAt, pid)
  );
});

export const wakeLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* wakeBehindInnerDoor() {
      const committed = input.seal
        ? yield* behindInnerDoor(
            input.id,
            wakeOwner(input.id, input.seal.ownerSession).pipe(
              ignore(`could not recover review ${input.id}`, "Warn")
            )
          )
        : undefined;

      return yield* commitResult(
        input.id,
        committed ? "revised" : "unchanged",
        committed
      );
    }),
  schemas: { input: SealInputSchema, output: TransactedSchema },
});
