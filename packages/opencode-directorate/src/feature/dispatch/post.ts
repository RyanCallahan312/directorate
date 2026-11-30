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

/** Whether a write's failure is the Mailroom's: the write never ran, or its writer stopped before it answered. */
const isMailroomFailure = Schema.is(
  Schema.Union([
    AskTimedOut,
    ClaimContested,
    MailroomClosed,
    NotAdmitted,
    WriterStopped,
  ])
);

/** Whether `cause` says the write never reached its review: it may not have run, and what it carried is still owed. */
const undelivered = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) => Cause.isFailReason(reason) && isMailroomFailure(reason.error)
  );

/** What a write a hook or the tap queued does once it committed: nothing, unless its caller says. */
const nothingAfter = () => Effect.void;

/**
 * A write a host hook makes to review `sealId`, queued now on the review (`Sessions.post`): from then on it belongs to
 * the review's Pump and the activation, never to the hook, which waits for it until the hook's deadline (`answered`). It
 * is never withdrawn at that deadline: it keeps its place in the review's queue, behind a long refresh or filing, bounded by
 * the door's own deadline. `after` runs once it committed, in the same ownership; one that fails, or never runs, is
 * logged as `label` and marks the review due to settle its runs from the host's record, so what it carried is not lost.
 * `settled`: the write's outcome, which the hook waits on.
 */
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

/** A hook write's answer if it came within the hook's deadline; none if it failed or is still queued. */
export const answered = <A, E>(write: Effect.Effect<A, E>) =>
  write.pipe(
    Effect.asSome,
    beforeHookDeadline("the review"),
    Effect.orElseSucceed(() => Option.none<A>())
  );

/** Who answers for a tap write's failure: the tap, while it still waits, or the write itself once the tap moved on. */
const AnswerableSchema = Schema.Literals(["tap", "write"]);

/** A tap write to review `seal` failed while the tap waited: the share fails, and the review reconciles. */
export class TapWriteFailed extends Schema.TaggedError<
  TapWriteFailed,
  { readonly brand: unique symbol }
>()("TapWriteFailed", { message: Schema.String, seal: SealIdSchema }) {}

/**
 * The tap's write of `event`'s news to review `sealId`, queued now on the review (`Sessions.post`), and the tap's wait
 * for it: at most HOOK_DEADLINE. From then on the write belongs to the review's Pump and the activation, never to the
 * tap. A write that fails while the tap waits fails the tap's share (the Station then marks the review to reconcile from
 * the host's record); one still queued at the deadline (behind a long refresh or filing) keeps its place, is never
 * withdrawn, and answers for itself: if it fails later, it marks the review due to reconcile, logged as `label`.
 * Whichever comes first, the failure or the deadline, decides who answers for it, so it is answered once. A write that
 * never reached its review (the activation closed or stood down, or its writer stopped first, or it was interrupted
 * unheard) owes `event` again to the tap of the Location that heard it, which applies it once more, since the host's
 * record does not show everything it carried; its review is marked owed a reconciliation too.
 */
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

    /**
     * Owes `event` again to the tap of the Location that heard it, and marks the review owed a reconciliation: its next
     * writer reconciles from the host's record even if that Location's tap never comes back to apply it.
     */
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
            // Interrupted before it was answered (the activation's close cut it off): it may never have run, so it is
            // owed (applying it again changes nothing if it did).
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

    // The deadline came first: the write is on its way, and a failure later is its own to answer for.
    if (Option.isNone(ended) && (yield* Deferred.succeed(answers, "tap"))) {
      return;
    }

    // The deadline came first, but the write failed in the same moment: its failure is still the tap's.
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
