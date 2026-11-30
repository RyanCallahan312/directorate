import { Cause, Deferred, Effect, Exit, Option, Schema } from "effect";

import {
  AskTimedOut,
  beforeHookDeadline,
  ClaimContested,
  Claims,
  HOOK_DEADLINE,
  MailroomClosed,
  NotAdmitted,
  oweEvent,
  reviewClaim,
  TappedAt,
  WriterStopped,
} from "../../platform/platform.ts";
import type { Revision } from "../../seal/door.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { BackgroundWrite } from "../../seal/seal.ts";
import type { DoorReview, Sessions } from "../../seal/seal.ts";
import type { SessionEvent } from "./events.ts";

const isMailroomFailure = Schema.is(
  Schema.Union([
    AskTimedOut,
    ClaimContested,
    MailroomClosed,
    NotAdmitted,
    WriterStopped,
  ])
);

const undelivered = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) => Cause.isFailReason(reason) && isMailroomFailure(reason.error)
  );

const nothingAfter = () => Effect.void;

export const hookWrite = <T extends Revision<unknown>, E>(
  sessions: typeof Sessions.Service,
  sealId: SealId,
  label: string,
  transition: (review: DoorReview) => Effect.Effect<T, E>,
  after: (out: T["out"] | undefined) => Effect.Effect<void> = nothingAfter
) =>
  sessions.post(sealId, BackgroundWrite.make({}), transition, (exit) =>
    Exit.match(exit, {
      onFailure: (cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning(
              `[directorate] ${label}: ${Cause.pretty(cause)}`
            ).pipe(Effect.andThen(sessions.reconcile(sealId))),
      onSuccess: after,
    })
  );

export const answered = <A, E>(write: Effect.Effect<A, E>) =>
  write.pipe(
    Effect.asSome,
    beforeHookDeadline("the review"),
    Effect.orElseSucceed(() => Option.none<A>())
  );

const AnswerableSchema = Schema.Literals(["tap", "write"]);

export class TapWriteFailed extends Schema.TaggedError<
  TapWriteFailed,
  { readonly brand: unique symbol }
>()("TapWriteFailed", { message: Schema.String, seal: SealIdSchema }) {}

export const tapWrite = <T extends Revision<unknown>, E>(
  sessions: typeof Sessions.Service,
  event: SessionEvent,
  sealId: SealId,
  label: string,
  transition: (review: DoorReview) => Effect.Effect<T, E>,
  after: (out: T["out"] | undefined) => Effect.Effect<void> = nothingAfter
) =>
  Effect.gen(function* tapped() {
    const answers = yield* Deferred.make<typeof AnswerableSchema.Type>();
    const claims = yield* Claims;
    const tappedAt = yield* TappedAt;

    const owe = claims.oweReconcile(reviewClaim(sealId)).pipe(
      Effect.andThen(
        Option.match(tappedAt, {
          onNone: () => Effect.void,
          onSome: (location) => oweEvent(location, event),
        })
      )
    );

    const { settled: writing } = yield* sessions.post(
      sealId,
      BackgroundWrite.make({}),
      transition,
      (exit) =>
        Exit.match(exit, {
          onFailure: (cause) =>
            Cause.hasInterruptsOnly(cause)
              ? owe
              : (undelivered(cause) ? owe : Effect.void).pipe(
                  Effect.andThen(Deferred.succeed(answers, "write")),
                  Effect.flatMap((tapWaits) =>
                    tapWaits
                      ? Effect.void
                      : Effect.logWarning(
                          `[directorate] ${label}: ${Cause.pretty(cause)}`
                        ).pipe(Effect.andThen(sessions.reconcile(sealId)))
                  )
                ),
          onSuccess: after,
        })
    );

    const ended = yield* Effect.exit(writing).pipe(
      Effect.timeoutOption(HOOK_DEADLINE)
    );

    if (Option.isNone(ended) && (yield* Deferred.succeed(answers, "tap"))) {
      return;
    }

    const exit = Option.isSome(ended)
      ? ended.value
      : yield* Effect.exit(writing);

    if (Exit.isSuccess(exit)) {
      return exit.value;
    }

    return yield* Cause.hasInterruptsOnly(exit.cause)
      ? Effect.failCause(exit.cause)
      : new TapWriteFailed({
          message: `${label}: ${Cause.pretty(exit.cause)}`,
          seal: sealId,
        });
  });
