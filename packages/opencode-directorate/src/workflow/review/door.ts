import { Cause, Deferred, Effect, Exit, Function, Option } from "effect";
import type { EventFromLogic } from "xstate";

import type {
  Channel,
  MailroomError,
  RequestId,
} from "../../platform/platform.ts";
import { currentEpochMillis } from "../../platform/stored.ts";
import { Records } from "../../records/records.ts";
import type { Quiet, Revision, Writer } from "../../seal/door.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type {
  DoorReview,
  DoorStepError,
  sessionsBase,
} from "../../seal/seal.ts";
import { forgetReviewLatch } from "./cancellation-latches.ts";
import type { reviewCancellation } from "./cancellation-latches.ts";
import type { ReviewJobs } from "./door-jobs.ts";
import type { reviewMachine } from "./machine/machine.ts";
import { TransactedSchema } from "./protocol.ts";
import type { Committed, DoorJob, OutcomeSchema } from "./protocol.ts";

export const latched =
  (cancel: Deferred.Deferred<true>) =>
  <X, EX>(effect: Effect.Effect<X, EX>) =>
    Effect.raceFirst(
      Effect.asSome(effect),
      Deferred.await(cancel).pipe(Effect.as(Option.none<X>()))
    );

export const commitResult = Effect.fnUntraced(function* commitResult(
  sealId: SealId,
  outcome: typeof OutcomeSchema.Type,
  committed?: Committed
) {
  const store = yield* Records;

  return TransactedSchema.make({
    at: yield* currentEpochMillis,
    outcome,
    seal: committed?.seal,
    version:
      committed?.version ??
      (yield* store
        .version(sealId)
        .pipe(Effect.orElseSucceed(Function.constUndefined))),
  });
});

type ReviewEvent = EventFromLogic<typeof reviewMachine>;

type ReachError =
  | MailroomError
  | Effect.Error<ReturnType<Records["Service"]["open"]>>;

type DoorError = DoorStepError | MailroomError;

interface ReviewSubmission {
  readonly ask: <A, E>(
    channel: Channel<A, E>,
    key: SealId,
    event: (requestId: RequestId) => ReviewEvent
  ) => Effect.Effect<A, E | ReachError>;
  readonly post: (
    channel: Channel<true, never>,
    key: SealId,
    event: (requestId: RequestId) => ReviewEvent,
    heard: (exit: Exit.Exit<true, ReachError>) => Effect.Effect<void>
  ) => Effect.Effect<unknown>;
}

export const finished = <A>(
  out: A,
  outcome: typeof OutcomeSchema.Type,
  committed?: Effect.Success<
    ReturnType<Effect.Success<typeof sessionsBase>["commit"]>
  >
) => ({ committed, out, outcome });

export type Finished<A> = ReturnType<typeof finished<A>>;

export const reviewJob =
  (store: Records["Service"]) =>
  <F extends Finished<unknown>, E>(
    sealId: SealId,
    whole: boolean,
    cancel: Deferred.Deferred<true>,
    answer: (exit: Exit.Exit<F["out"], E>) => Effect.Effect<unknown>,
    work: (
      guard: <X, EX>(
        effect: Effect.Effect<X, EX>
      ) => Effect.Effect<Option.Option<X>, EX>
    ) => Effect.Effect<F, E>
  ): DoorJob =>
    Effect.uninterruptibleMask((restore) =>
      work((effect) =>
        whole ? Effect.asSome(effect) : restore(latched(cancel)(effect))
      )
    ).pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        answer(exit.pipe(Exit.map(({ out }) => out))).pipe(
          Effect.andThen(
            Exit.match(exit, {
              onFailure: () => commitResult(sealId, "refused"),
              onSuccess: (done) =>
                commitResult(sealId, done.outcome, done.committed),
            })
          )
        )
      ),
      Effect.uninterruptible,
      Effect.provideService(Records, store)
    );

export const reviewDoorWork =
  (base: Effect.Success<typeof sessionsBase>) =>
  <T extends Revision<unknown>, E>(
    sealId: SealId,
    writer: Writer,
    transition: (review: DoorReview) => Effect.Effect<T, E>
  ) =>
  (
    guard: <X, EX>(
      effect: Effect.Effect<X, EX>
    ) => Effect.Effect<Option.Option<X>, EX>
  ) =>
    Effect.gen(function* transact() {
      const staged = yield* guard(base.stage(sealId, writer, transition));

      if (Option.isNone(staged)) {
        return finished<T["out"] | undefined>(undefined, "cancelled");
      }

      const committed = yield* base.commit(sealId, staged.value);
      const { revision } = staged.value;

      return finished<T["out"] | undefined>(
        revision?.out,
        revision?.report === undefined ? "revised" : "filed",
        committed
      );
    });

export const submitReviewCommand = (
  office: ReviewSubmission,
  doors: Channel<true, never>,
  jobs: ReviewJobs["Service"],
  cancels: ReturnType<typeof reviewCancellation>,
  jobOf: ReturnType<typeof reviewJob>
) =>
  Effect.fn("Review.command")(function* command<A, E>(
    sealId: SealId,
    whole: boolean,
    work: (
      guard: <X, EX>(
        effect: Effect.Effect<X, EX>
      ) => Effect.Effect<Option.Option<X>, EX>
    ) => Effect.Effect<Finished<A>, E>
  ) {
    const reply = yield* Deferred.make<A, E>();
    const cancel = yield* Deferred.make<true>();
    let queuedId: RequestId | undefined;

    const job = (requestId: RequestId): DoorJob =>
      jobOf(
        sealId,
        whole,
        cancel,
        (exit) =>
          Deferred.done(reply, exit).pipe(
            Effect.andThen(doors.reply(requestId, Exit.succeed(true))),
            Effect.andThen(forgetReviewLatch(cancels)(requestId))
          ),
        work
      );

    yield* office
      .ask(doors, sealId, (requestId) => {
        queuedId = requestId;
        jobs.queue(requestId, job(requestId));
        cancels.register(requestId, cancel);

        return { requestId, type: "TRANSACT" as const };
      })
      .pipe(
        Effect.onInterrupt(() => Deferred.succeed(cancel, true)),
        Effect.ensuring(
          Effect.sync(() => {
            if (queuedId !== undefined && jobs.discardQueued(queuedId)) {
              cancels.forget(queuedId);
            }
          })
        )
      );

    return yield* Deferred.await(reply);
  });

const completePosted =
  <A, E>(
    bodyReply: Deferred.Deferred<A, E>,
    settled: Deferred.Deferred<A, E>,
    then: (exit: Exit.Exit<A, E>) => Effect.Effect<void>,
    discardUntaken: () => void
  ) =>
  (delivery: Exit.Exit<unknown, E>) =>
    Effect.gen(function* heardOutcome() {
      discardUntaken();

      const outcome = Exit.isFailure(delivery)
        ? Exit.failCause(delivery.cause)
        : yield* Effect.exit(Deferred.await(bodyReply));

      yield* then(outcome).pipe(
        Effect.ensuring(Deferred.done(settled, outcome))
      );
    });

export const postReviewCommand =
  (
    { post: postOnActivation }: Pick<ReviewSubmission, "post">,
    doors: Channel<true, never>,
    jobs: ReviewJobs["Service"],
    cancels: ReturnType<typeof reviewCancellation>,
    jobOf: ReturnType<typeof reviewJob>,
    doorWork: ReturnType<typeof reviewDoorWork>
  ) =>
  <T extends Revision<unknown>, E>(
    sealId: SealId,
    writer: Quiet,
    transition: (review: DoorReview) => Effect.Effect<T, E>,
    then: (
      exit: Exit.Exit<T["out"] | undefined, DoorError | E>
    ) => Effect.Effect<void>
  ) =>
    Effect.gen(function* posted() {
      const bodyReply = yield* Deferred.make<
        T["out"] | undefined,
        DoorError | E
      >();

      const settled = yield* Deferred.make<
        T["out"] | undefined,
        DoorError | E
      >();

      const cancel = yield* Deferred.make<true>();
      let queuedRequest: RequestId | undefined;

      const work = doorWork(sealId, writer, transition);

      const onPostedOutcome = completePosted(bodyReply, settled, then, () => {
        if (queuedRequest !== undefined && jobs.discardQueued(queuedRequest)) {
          cancels.forget(queuedRequest);
        }
      });

      yield* postOnActivation(
        doors,
        sealId,
        (requestId) => {
          queuedRequest = requestId;
          cancels.register(requestId, cancel);
          jobs.queue(
            requestId,
            jobOf(
              sealId,
              false,
              cancel,
              (exit) =>
                Deferred.done(bodyReply, exit).pipe(
                  Effect.andThen(doors.reply(requestId, Exit.succeed(true))),
                  Effect.andThen(forgetReviewLatch(cancels)(requestId))
                ),
              work
            )
          );

          return { requestId, type: "TRANSACT" as const };
        },
        onPostedOutcome
      );

      const awaitPostedOutcome = Deferred.await(settled);

      return { afterHandled: awaitPostedOutcome };
    });

export const submitTypedReviewCommand =
  (office: ReviewSubmission, cancels: ReturnType<typeof reviewCancellation>) =>
  <A, E>(
    channel: Channel<A, E>,
    sealId: SealId,
    event: (requestId: RequestId) => ReviewEvent
  ) =>
    Effect.gen(function* typedCommand() {
      const cancel = yield* Deferred.make<true>();
      let issued: RequestId | undefined;

      return yield* office
        .ask(channel, sealId, (requestId) => {
          issued = requestId;
          cancels.register(requestId, cancel);

          return event(requestId);
        })
        .pipe(
          Effect.onInterrupt(() => Deferred.succeed(cancel, true)),
          Effect.ensuring(
            Effect.suspend(() => forgetReviewLatch(cancels)(issued))
          )
        );
    });

export const answerOf = <A, E, B, F>(
  exit: Exit.Exit<A, E>,
  f: (a: A) => Exit.Exit<B, F>
): Exit.Exit<B, E | F> =>
  Exit.match(exit, {
    onFailure: (cause): Exit.Exit<B, E | F> => Exit.failCause(cause),
    onSuccess: f,
  });

export const gone = Exit.failCause(Cause.interrupt());

export type ReviewLatchLookup = (
  id: RequestId | undefined
) => Option.Option<Deferred.Deferred<true>>;
