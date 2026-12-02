import { createEffectLogic } from "@xstate/effect";
import { Context, Effect, Exit, Option } from "effect";

import type { Channel } from "../../../platform/platform.ts";
import { Records } from "../../../records/records.ts";
import type { SealId } from "../../../seal/seal-id.ts";
import type { DoorStepError, withBudgetFooter } from "../../../seal/seal.ts";
import type { forgetReviewLatch } from "../cancellation-latches.ts";
import { answerOf, commitResult, gone } from "../door.ts";
import type { reviewJob, reviewDoorWork, ReviewLatchLookup } from "../door.ts";
import { refreshed } from "../lifecycle.ts";
import { RefreshInputSchema, TransactedSchema } from "../protocol.ts";
import type { RefreshRequest, Transacted } from "../protocol.ts";
import type { LedgerError } from "./file.ts";

export class ReviewRefresh extends Context.Service<
  ReviewRefresh,
  {
    readonly refresh: (
      id: SealId,
      request: RefreshRequest | undefined
    ) => Effect.Effect<Transacted>;
  }
>()("directorate/ReviewRefresh") {}

export const refreshLogic = createEffectLogic({
  effect: ({ input }) =>
    ReviewRefresh.use(({ refresh }) => refresh(input.id, input.refresh)),
  schemas: { input: RefreshInputSchema, output: TransactedSchema },
});

export type RefreshAnswer = Effect.Success<ReturnType<typeof withBudgetFooter>>;

export type RefreshError =
  | DoorStepError
  | Effect.Error<ReturnType<typeof refreshed<LedgerError>>>;

export const reviewRefresh =
  (
    store: Records["Service"],
    latchOf: ReviewLatchLookup,
    forgetLatch: ReturnType<typeof forgetReviewLatch>,
    jobOf: ReturnType<typeof reviewJob>,
    doorWork: ReturnType<typeof reviewDoorWork>,
    refreshes: Channel<RefreshAnswer, RefreshError>,
    services: Context.Context<
      Effect.Services<ReturnType<typeof refreshed<LedgerError>>>
    >
  ) =>
  (sealId: SealId, request: RefreshRequest | undefined) =>
    Effect.suspend(() => {
      const latch = latchOf(request?.requestId);

      if (request === undefined || Option.isNone(latch)) {
        return commitResult(sealId, "cancelled").pipe(
          Effect.provideService(Records, store)
        );
      }

      const { call, requestId } = request;

      const work = doorWork(sealId, call, (review) =>
        refreshed(review).pipe(Effect.provideContext(services))
      );

      return jobOf(
        sealId,
        false,
        latch.value,
        (exit) =>
          refreshes.reply(
            requestId,
            answerOf(exit, (out) =>
              out === undefined ? gone : Exit.succeed(out)
            )
          ),
        work
      );
    }).pipe(Effect.ensuring(forgetLatch(request?.requestId)));
