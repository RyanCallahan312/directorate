import { Effect } from "effect";

import type { SessionId } from "#platform/host-id.ts";
import type { Mailroom } from "#platform/platform.ts";
import type { abandonReview, issueDirective } from "#report/report.ts";
import type {
  reviewCancellation,
  reviewDoorWork,
  submitTypedReviewCommand,
} from "#review/door.ts";
import { reviewFiling } from "#review/effect/file.ts";
import type {
  AbandonError,
  LedgerError,
  ReportError,
} from "#review/effect/file.ts";
import type { ProseSchema, ToolCall } from "#seal/door.ts";
import type { SealId } from "#seal/seal-id.ts";

export const reviewFilingChannels = Effect.fnUntraced(function* filingChannels(
  mailroom: Mailroom["Service"],
  cancels: ReturnType<typeof reviewCancellation>,
  doorWork: ReturnType<typeof reviewDoorWork>
) {
  const reports = yield* mailroom.channel<string, ReportError>();
  const abandons = yield* mailroom.channel<undefined, AbandonError>();

  const provide = yield* Effect.context<
    | Effect.Services<ReturnType<typeof issueDirective<LedgerError>>>
    | Effect.Services<ReturnType<typeof abandonReview<LedgerError>>>
  >().pipe(Effect.map((services) => Effect.provideContext(services)));

  return {
    filing: {
      file: reviewFiling(cancels, doorWork, reports, abandons, provide),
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
