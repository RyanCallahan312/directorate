import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Option,
  Schema,
} from "effect";

import {
  AskTimedOut,
  beforeHookDeadline,
  ClaimContested,
  MailroomClosed,
  NotAdmitted,
  oweEvent,
  reviewClaim,
  TappedAt,
  WriterCarryover,
  WriterStopped,
} from "../../platform/platform.ts";
import type { Revision } from "../../seal/door.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { BackgroundWrite } from "../../seal/seal.ts";
import type {
  DoorReview,
  ReviewDoor,
  ReviewReconciliation,
} from "../../seal/seal.ts";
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

const failedPost =
  (
    reconciliation: Pick<ReviewReconciliation["Service"], "reconcile">,
    seal: SealId,
    label: string
  ) =>
  (cause: Cause.Cause<unknown>) =>
    Effect.logWarning(`[directorate] ${label}: ${Cause.pretty(cause)}`).pipe(
      Effect.andThen(reconciliation.reconcile(seal))
    );

export const hookWrite = <T extends Revision<unknown>, E>(
  ports: Pick<ReviewDoor["Service"], "post"> &
    Pick<ReviewReconciliation["Service"], "reconcile">,
  sealId: SealId,
  label: string,
  transition: (review: DoorReview) => Effect.Effect<T, E>,
  after: (out: T["out"] | undefined) => Effect.Effect<void> = nothingAfter
) =>
  ports.post(sealId, BackgroundWrite.make({}), transition, (exit) =>
    Exit.match(exit, {
      onFailure: (cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : failedPost(ports, sealId, label)(cause),
      onSuccess: after,
    })
  );

export const awaitPostedWrite = <A, E>(write: Effect.Effect<A, E>) =>
  write.pipe(
    Effect.asSome,
    beforeHookDeadline("the review"),
    Effect.orElseSucceed(() => Option.none<A>())
  );

const TapFailureRaceSchema = Schema.Literals([
  "deadlineElapsed",
  "failureObserved",
]);

type TapFailureRace = typeof TapFailureRaceSchema.Type;

const TAP_WRITE_WAIT = Duration.seconds(10);

export class TapWriteFailed extends Schema.TaggedError<
  TapWriteFailed,
  { readonly brand: unique symbol }
>()("TapWriteFailed", { message: Schema.String, seal: SealIdSchema }) {}

const awaitTapOutcome = <A, E>(
  writing: Effect.Effect<A, E>,
  answers: Deferred.Deferred<TapFailureRace>
) =>
  Effect.gen(function* tapOutcome() {
    const ended = yield* Effect.exit(writing).pipe(
      Effect.timeoutOption(TAP_WRITE_WAIT)
    );

    if (Option.isSome(ended)) {
      return ended.value;
    }

    if (yield* Deferred.succeed(answers, "deadlineElapsed")) {
      return;
    }

    return yield* Effect.exit(writing);
  });

const failedTap =
  (
    answers: Deferred.Deferred<TapFailureRace>,
    owe: Effect.Effect<void>,
    late: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
  ) =>
  (cause: Cause.Cause<unknown>) =>
    Cause.hasInterruptsOnly(cause)
      ? owe
      : (undelivered(cause) ? owe : Effect.void).pipe(
          Effect.andThen(Deferred.succeed(answers, "failureObserved")),
          Effect.flatMap((tapWaits) => (tapWaits ? Effect.void : late(cause)))
        );

export const tapWrite = <T extends Revision<unknown>, E>(
  ports: Pick<ReviewDoor["Service"], "post"> &
    Pick<ReviewReconciliation["Service"], "reconcile">,
  event: SessionEvent,
  sealId: SealId,
  label: string,
  transition: (review: DoorReview) => Effect.Effect<T, E>,
  after: (out: T["out"] | undefined) => Effect.Effect<void> = nothingAfter
) =>
  Effect.gen(function* tapped() {
    const answers = yield* Deferred.make<TapFailureRace>();
    const carryover = yield* WriterCarryover;
    const tappedAt = yield* TappedAt;

    const owe = carryover.oweReconcile(reviewClaim(sealId)).pipe(
      Effect.andThen(
        Option.match(tappedAt, {
          onNone: () => Effect.void,
          onSome: (location) => oweEvent(location, event),
        })
      )
    );

    const { afterHandled: writing } = yield* ports.post(
      sealId,
      BackgroundWrite.make({}),
      transition,
      (exit) =>
        Exit.match(exit, {
          onFailure: failedTap(answers, owe, failedPost(ports, sealId, label)),
          onSuccess: after,
        })
    );

    const exit = yield* awaitTapOutcome(writing, answers);

    if (!exit) {
      return;
    }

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
