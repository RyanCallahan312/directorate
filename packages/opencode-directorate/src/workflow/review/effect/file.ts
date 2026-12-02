import { createEffectLogic } from "@xstate/effect";
import { Context, Effect, Exit, Function, Option, Result } from "effect";

import {
  fileUnattended,
  issueDirective,
} from "../../../feature/report/report.ts";
import type { Channel, RequestId } from "../../../platform/platform.ts";
import { Records } from "../../../records/records.ts";
import type { ProseSchema } from "../../../seal/door.ts";
import type { SealId } from "../../../seal/seal-id.ts";
import { BackgroundWrite } from "../../../seal/seal.ts";
import type {
  DoorReview,
  DoorStepError,
  ProtocolHold,
} from "../../../seal/seal.ts";
import type { forgetReviewLatch } from "../cancellation-latches.ts";
import { answerOf, commitResult, gone } from "../door.ts";
import type { reviewJob, reviewDoorWork, ReviewLatchLookup } from "../door.ts";
import {
  FilingInputSchema,
  FilingRequestSchema,
  TransactedSchema,
} from "../protocol.ts";
import type { FilingRequest, Transacted } from "../protocol.ts";

export class ReviewFiling extends Context.Service<
  ReviewFiling,
  {
    readonly file: (
      id: SealId,
      request: FilingRequest | undefined
    ) => Effect.Effect<Transacted>;
  }
>()("directorate/ReviewFiling") {}

export const fileLogic = createEffectLogic({
  effect: ({ input }) =>
    ReviewFiling.use(({ file }) => file(input.id, input.filing)),
  schemas: { input: FilingInputSchema, output: TransactedSchema },
});

export type LedgerError = Effect.Error<DoorReview["ledger"]>;

export type ReportError =
  | DoorStepError
  | ProtocolHold
  | Effect.Error<ReturnType<typeof issueDirective<LedgerError>>>;

export type AutoReportError =
  | DoorStepError
  | Effect.Error<ReturnType<typeof fileUnattended<LedgerError>>>;

const fileLiaison = (
  review: DoorReview,
  prose: typeof ProseSchema.Type,
  services: Context.Context<
    Effect.Services<ReturnType<typeof issueDirective<LedgerError>>>
  >
) => issueDirective(review, prose).pipe(Effect.provideContext(services));

const reportMarkdown = (
  out: Effect.Success<ReturnType<typeof fileLiaison>>["out"] | undefined
) => {
  if (out === undefined) {
    return gone;
  }

  return Result.match(out, {
    onFailure: (hold) => Exit.fail(hold),
    onSuccess: ({ md }) => Exit.succeed(md),
  });
};

const answerUnattended = (
  replies: Channel<undefined, AutoReportError>,
  sealId: SealId,
  requestId: RequestId | undefined,
  exit: Exit.Exit<unknown, AutoReportError>
) => {
  if (requestId !== undefined) {
    return replies.reply(
      requestId,
      answerOf(exit, () => Exit.succeed(Function.constUndefined()))
    );
  }

  return Exit.match(exit, {
    onFailure: (cause) =>
      Effect.logWarning(
        `[directorate] could not save the deadline report for ${sealId}`,
        cause
      ),
    onSuccess: () => Effect.void,
  });
};

export const reviewFiling =
  (
    store: Records["Service"],
    armed: Effect.Effect<boolean>,
    latchOf: ReviewLatchLookup,
    forgetLatch: ReturnType<typeof forgetReviewLatch>,
    jobOf: ReturnType<typeof reviewJob>,
    doorWork: ReturnType<typeof reviewDoorWork>,
    reports: Channel<string, ReportError>,
    autoReports: Channel<undefined, AutoReportError>,
    services: Context.Context<
      | Effect.Services<ReturnType<typeof issueDirective<LedgerError>>>
      | Effect.Services<ReturnType<typeof fileUnattended<LedgerError>>>
    >
  ) =>
  (sealId: SealId, request: FilingRequest | undefined) =>
    Effect.gen(function* filing() {
      const latch = latchOf(request?.requestId);

      const unarmed = request?.requestId === undefined && !(yield* armed);

      if (request === undefined || Option.isNone(latch) || unarmed) {
        return yield* commitResult(sealId, "cancelled").pipe(
          Effect.provideService(Records, store)
        );
      }

      return yield* FilingRequestSchema.match(request, {
        AutoReport: ({ abandonedBy, reason, requestId }) => {
          const work = doorWork(sealId, BackgroundWrite.make({}), (review) =>
            fileUnattended(review, reason, abandonedBy).pipe(
              Effect.provideContext(services)
            )
          );

          return jobOf(
            sealId,
            false,
            latch.value,
            (exit) => answerUnattended(autoReports, sealId, requestId, exit),
            work
          );
        },
        Report: ({ call, prose, requestId }) => {
          const work = doorWork(sealId, call, (review) =>
            fileLiaison(review, prose, services)
          );

          return jobOf(
            sealId,
            false,
            latch.value,
            (exit) => reports.reply(requestId, answerOf(exit, reportMarkdown)),
            work
          );
        },
      });
    }).pipe(Effect.ensuring(forgetLatch(request?.requestId)));
