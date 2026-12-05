import { Effect } from "effect";

import type {
  abandonReview,
  issueDirective,
} from "../../feature/report/report.ts";
import type { SessionId } from "../../platform/host-id.ts";
import type { Mailroom } from "../../platform/platform.ts";
import type { ProseSchema, ToolCall } from "../../seal/door.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type {
  reviewCancellation,
  reviewDoorWork,
  submitTypedReviewCommand,
} from "./door.ts";
import { reviewFiling } from "./effect/file.ts";
import type { AbandonError, LedgerError, ReportError } from "./effect/file.ts";

export const reviewFilingChannels = Effect.fnUntraced(function* filingChannels(
  mailroom: Mailroom["Service"],
  cancels: ReturnType<typeof reviewCancellation>,
  doorWork: ReturnType<typeof reviewDoorWork>
) {
  const reports = yield* mailroom.channel<string, ReportError>();
  const abandons = yield* mailroom.channel<undefined, AbandonError>();

  const services = yield* Effect.context<
    | Effect.Services<ReturnType<typeof issueDirective<LedgerError>>>
    | Effect.Services<ReturnType<typeof abandonReview<LedgerError>>>
  >();

  return {
    filing: {
      file: reviewFiling(cancels, doorWork, reports, abandons, services),
    },
    submit: (typed: ReturnType<typeof submitTypedReviewCommand>) => ({
      abandon: (sealId: SealId, abandonedBy: SessionId) =>
        typed(abandons, sealId, (requestId) => ({
          abandonedBy,
          requestId,
          type: "ABANDON" as const,
        })).pipe(Effect.withSpan("Review.abandon")),
      report: (
        sealId: SealId,
        call: ToolCall,
        prose: typeof ProseSchema.Type
      ) =>
        typed(reports, sealId, (requestId) => ({
          call,
          prose,
          requestId,
          type: "REPORT" as const,
        })).pipe(Effect.withSpan("Review.report")),
    }),
  };
});
