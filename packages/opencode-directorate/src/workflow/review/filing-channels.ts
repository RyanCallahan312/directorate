import { Context, Deferred, Effect, Option } from "effect";

import type {
  fileUnattended,
  issueDirective,
} from "../../feature/report/report.ts";
import type { SessionId } from "../../platform/host-id.ts";
import type { Channel, Mailroom, RequestId } from "../../platform/platform.ts";
import type { ProseSchema, ToolCall } from "../../seal/door.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type { sessionsBase } from "../../seal/seal.ts";
import { forgetReviewLatch } from "./cancellation-latches.ts";
import type { reviewCancellation } from "./cancellation-latches.ts";
import type {
  reviewDoorWork,
  reviewJob,
  submitTypedReviewCommand,
} from "./door.ts";
import { reviewFiling } from "./effect/file.ts";
import type {
  AutoReportError,
  LedgerError,
  ReportError,
} from "./effect/file.ts";
import { reviewRefresh } from "./effect/refresh.ts";
import type { RefreshAnswer, RefreshError } from "./effect/refresh.ts";
import type { refreshed } from "./lifecycle.ts";

const filingSubmissions = (
  typed: ReturnType<typeof submitTypedReviewCommand>,
  reports: Channel<string, ReportError>,
  autoReports: Channel<undefined, AutoReportError>,
  refreshes: Channel<RefreshAnswer, RefreshError>
) => ({
  autoReport: (sealId: SealId, reason: string, abandonedBy?: SessionId) =>
    typed(autoReports, sealId, (requestId) => ({
      abandonedBy,
      reason,
      requestId,
      type: "AUTO_REPORT" as const,
    })).pipe(Effect.withSpan("Review.autoReport")),
  refresh: (sealId: SealId, call: ToolCall) =>
    typed(refreshes, sealId, (requestId) => ({
      call,
      requestId,
      type: "REFRESH" as const,
    })).pipe(Effect.withSpan("Review.refresh")),
  report: (sealId: SealId, call: ToolCall, prose: typeof ProseSchema.Type) =>
    typed(reports, sealId, (requestId) => ({
      call,
      prose,
      requestId,
      type: "REPORT" as const,
    })).pipe(Effect.withSpan("Review.report")),
});

export class ReviewDoorRefresh extends Context.Service<
  ReviewDoorRefresh,
  Pick<ReturnType<typeof filingSubmissions>, "refresh">
>()("directorate/ReviewDoorRefresh") {}

export const reviewFilingChannels = Effect.fnUntraced(function* filingChannels(
  mailroom: Mailroom["Service"],
  store: Effect.Success<typeof sessionsBase>["store"],
  armed: Effect.Effect<boolean>,
  cancels: ReturnType<typeof reviewCancellation>,
  jobOf: ReturnType<typeof reviewJob>,
  doorWork: ReturnType<typeof reviewDoorWork>
) {
  const reports = yield* mailroom.channel<string, ReportError>();
  const autoReports = yield* mailroom.channel<undefined, AutoReportError>();
  const refreshes = yield* mailroom.channel<RefreshAnswer, RefreshError>();

  const services = yield* Effect.context<
    | Effect.Services<ReturnType<typeof issueDirective<LedgerError>>>
    | Effect.Services<ReturnType<typeof refreshed<LedgerError>>>
    | Effect.Services<ReturnType<typeof fileUnattended<LedgerError>>>
  >();

  const forgetLatch = forgetReviewLatch(cancels);
  const deadlineLatch = yield* Deferred.make<true>();

  const latchOf = (requestId: RequestId | undefined) =>
    requestId === undefined
      ? Option.some(deadlineLatch)
      : cancels.latchOf(requestId);

  return {
    filing: {
      file: reviewFiling(
        store,
        armed,
        latchOf,
        forgetLatch,
        jobOf,
        doorWork,
        reports,
        autoReports,
        services
      ),
    },
    refreshing: {
      refresh: reviewRefresh(
        store,
        latchOf,
        forgetLatch,
        jobOf,
        doorWork,
        refreshes,
        services
      ),
    },
    submit: (typed: ReturnType<typeof submitTypedReviewCommand>) =>
      filingSubmissions(typed, reports, autoReports, refreshes),
  };
});
