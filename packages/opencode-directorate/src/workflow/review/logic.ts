import { createEffectLogic } from "@xstate/effect";
import { DateTime, Effect } from "effect";

import { settleChildren } from "../../feature/dispatch/dispatch.ts";
import { ignore } from "../../platform/error.ts";
import type { Seal } from "../../seal/record.ts";
import { adopted } from "./door.ts";
import { behindInnerDoor } from "./inner-door.ts";
import { SealInputSchema, TransactedSchema } from "./protocol.ts";
import { GRACE_MS } from "./window.ts";

export { ReviewDesk } from "./desk.ts";

export { HOST_READ_TIMEOUT, probeLogic, recoverable } from "./effect/probe.ts";

export { WAKE_TIMEOUT, wakeLogic } from "./effect/wake.ts";

export { InnerDoor } from "./inner-door.ts";

export { refreshLogic } from "./effect/refresh.ts";

export { fileLogic } from "./effect/file.ts";

export { adopted } from "./door.ts";

export { captureLogic } from "./effect/capture.ts";

export { restoreLogic } from "./effect/restore.ts";

export { transactLogic } from "./effect/transact.ts";

export { epilogueLogic, notifyRecoveredReview } from "./effect/epilogue.ts";

export { freshLogic } from "./effect/fresh.ts";

export { settingsLogic } from "./effect/settings.ts";

export {
  AutoReportRequestSchema,
  CommittedSchema,
  FilingInputSchema,
  FilingRequestSchema,
  FreshInputSchema,
  IdInputSchema,
  LineAnswerSchema,
  OutcomeSchema,
  RefreshInputSchema,
  RefreshRequestSchema,
  ReportRequestSchema,
  RequestInputSchema,
  SealInputSchema,
  TransactedSchema,
} from "./protocol.ts";

export type {
  DoorJob,
  FilingRequest,
  RefreshRequest,
  Transacted,
} from "./protocol.ts";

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

      return yield* adopted(input.id, "unchanged", committed);
    }),
  schemas: { input: SealInputSchema, output: TransactedSchema },
});

export const overdueAt = (seal: Seal, at: number) =>
  at >= DateTime.toEpochMillis(seal.deadline) + GRACE_MS;
