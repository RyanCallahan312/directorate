import { createEffectLogic } from "@xstate/effect";
import { Context, Effect, Exit, Function, Option, Result } from "effect";

import {
  abandonReview,
  issueDirective,
} from "../../../feature/report/report.ts";
import type { Channel } from "../../../platform/platform.ts";
import type { ProseSchema } from "../../../seal/door.ts";
import type { SealId } from "../../../seal/seal-id.ts";
import { BackgroundWrite } from "../../../seal/seal.ts";
import type {
  DoorReview,
  DoorStepError,
  ProtocolHold,
} from "../../../seal/seal.ts";
import { answerOf, commitResult, gone, reviewJob } from "../door.ts";
import type { reviewDoorWork, reviewCancellation } from "../door.ts";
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
      request: FilingRequest
    ) => Effect.Effect<Transacted>;
  }
>()("directorate/ReviewFiling") {}

export const fileRequest = (input: typeof FilingInputSchema.Type) =>
  ReviewFiling.use(({ file }) => file(input.id, input.filing));

export const fileLogic = createEffectLogic({
  effect: ({ input }) => fileRequest(input),
  schemas: { input: FilingInputSchema, output: TransactedSchema },
});

export type LedgerError = Effect.Error<DoorReview["ledger"]>;

export type ReportError =
  | DoorStepError
  | ProtocolHold
  | Effect.Error<ReturnType<typeof issueDirective<LedgerError>>>;

export type AbandonError =
  | DoorStepError
  | Effect.Error<ReturnType<typeof abandonReview<LedgerError>>>;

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

export const reviewFiling =
  (
    cancels: ReturnType<typeof reviewCancellation>,
    doorWork: ReturnType<typeof reviewDoorWork>,
    reports: Channel<string, ReportError>,
    abandons: Channel<undefined, AbandonError>,
    services: Context.Context<
      | Effect.Services<ReturnType<typeof issueDirective<LedgerError>>>
      | Effect.Services<ReturnType<typeof abandonReview<LedgerError>>>
    >
  ) =>
  (sealId: SealId, request: FilingRequest) =>
    Effect.gen(function* filing() {
      const latch = cancels.latchOf(request.requestId);

      if (Option.isNone(latch)) {
        return yield* commitResult();
      }

      return yield* FilingRequestSchema.match(request, {
        Abandon: ({ abandonedBy, requestId }) => {
          const work = doorWork(sealId, BackgroundWrite.make({}), (review) =>
            abandonReview(review, abandonedBy).pipe(
              Effect.provideContext(services)
            )
          );

          return reviewJob(
            latch.value,
            (exit) =>
              abandons.reply(
                requestId,
                exit.pipe(Exit.map(Function.constUndefined))
              ),
            work
          );
        },
        Report: ({ call, prose, requestId }) => {
          const work = doorWork(sealId, call, (review) =>
            fileLiaison(review, prose, services)
          );

          return reviewJob(
            latch.value,
            (exit) => reports.reply(requestId, answerOf(exit, reportMarkdown)),
            work
          );
        },
      });
    });
