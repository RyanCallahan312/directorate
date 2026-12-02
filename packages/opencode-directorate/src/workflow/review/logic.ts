import { createEffectLogic } from "@xstate/effect";
import { DateTime, Duration, Effect } from "effect";

import { settleChildren } from "../../feature/dispatch/dispatch.ts";
import { ignore } from "../../platform/error.ts";
import type { Seal } from "../../seal/record.ts";
import { commitResult } from "./door.ts";
import { behindInnerDoor } from "./inner-door.ts";
import { SealInputSchema, TransactedSchema } from "./protocol.ts";
import { REVIEW_FILING_GRACE } from "./window.ts";

export const OVERDUE_REASON =
  "the Liaison did not report before lockdown; filed automatically";

export const reconcileLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* reconcile() {
      const { seal } = input;

      const committed =
        seal && seal.id === input.id
          ? yield* behindInnerDoor(
              input.id,
              settleChildren(seal, input.id).pipe(
                ignore(`could not recover review ${input.id}`, "Warn")
              )
            )
          : undefined;

      return yield* commitResult(input.id, "unchanged", committed);
    }),
  schemas: { input: SealInputSchema, output: TransactedSchema },
});

export const overdueAt = (seal: Seal, at: number) =>
  at >=
  DateTime.toEpochMillis(seal.deadline) +
    Duration.toMillis(REVIEW_FILING_GRACE);
