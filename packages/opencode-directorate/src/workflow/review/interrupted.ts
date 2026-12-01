import type { SessionMessage } from "@opencode/schema/session-message";
import { DateTime } from "effect";

import {
  hostMessageCreatedAt,
  isHostOutcomeInterrupted,
  hostIdleMessages,
} from "../../platform/platform.ts";
import type { Seal } from "../../seal/record.ts";

const interruptionCutoff = (seal: Pick<Seal, "createdAt" | "resumedAt">) =>
  seal.resumedAt
    ? DateTime.isGreaterThan(seal.resumedAt)
    : DateTime.isGreaterThanOrEqualTo(seal.createdAt);

export const interruptedReview = (
  seal: Pick<Seal, "createdAt" | "halted" | "resumedAt">,
  messages: readonly SessionMessage.Info[]
) => {
  if (seal.halted) {
    return true;
  }

  const countsForCurrentCustody = interruptionCutoff(seal);

  return hostIdleMessages(messages).some(
    (turn) =>
      isHostOutcomeInterrupted(turn.outcome) &&
      countsForCurrentCustody(hostMessageCreatedAt(turn))
  );
};
