import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  MutableHashMap,
  Option,
} from "effect";
import type { EventFromLogic } from "xstate";

import type {
  Channel,
  MailroomError,
  RequestId,
} from "../../platform/platform.ts";
import { currentEpochMillis } from "../../platform/stored.ts";
import type { Records } from "../../records/records.ts";
import type { Quiet, Revision, Writer } from "../../seal/door.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type {
  DoorReview,
  DoorStepError,
  sessionsBase,
} from "../../seal/seal.ts";
import type { reviewMachine } from "./machine/machine.ts";
import { TransactedSchema } from "./protocol.ts";
import type { Committed, DoorJob, LineAnswerSchema } from "./protocol.ts";

export const latched =
  (cancel: Deferred.Deferred<true>) =>
  <X, EX>(effect: Effect.Effect<X, EX>) =>
    Deferred.isDone(cancel).pipe(
      Effect.flatMap((cancelled) =>
        cancelled
          ? Effect.succeedNone
          : Effect.raceFirst(
              Effect.asSome(effect),
              Deferred.await(cancel).pipe(Effect.as(Option.none<X>()))
            )
      )
    );

export const commitResult = Effect.fnUntraced(function* commitResult(
  committed?: Committed
) {
  return TransactedSchema.make({
    at: yield* currentEpochMillis,
    seal: committed?.seal,
    version: committed?.version,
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
  committed?: Effect.Success<
    ReturnType<Effect.Success<typeof sessionsBase>["commit"]>
  >
) => ({ committed, out });

type Finished<A> = ReturnType<typeof finished<A>>;

export const reviewJob = <F extends Finished<unknown>, E>(
  cancel: Deferred.Deferred<true>,
  answer: (exit: Exit.Exit<F["out"], E>) => Effect.Effect<unknown>,
  work: (
    guard: <X, EX>(
      effect: Effect.Effect<X, EX>
    ) => Effect.Effect<Option.Option<X>, EX>
  ) => Effect.Effect<F, E>
): DoorJob =>
  Effect.uninterruptibleMask((restore) =>
    work((effect) => restore(latched(cancel)(effect))).pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        answer(exit.pipe(Exit.map(({ out }) => out))).pipe(
          Effect.andThen(
            Exit.match(exit, {
              onFailure: () => commitResult(),
              onSuccess: (done) => commitResult(done.committed),
            })
          )
        )
      )
    )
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
        return finished<T["out"] | undefined>(undefined);
      }

      const committed = yield* base.commit(sealId, staged.value);
      const { revision } = staged.value;

      return finished<T["out"] | undefined>(revision?.out, committed);
    });

export const submitReviewCommand = (
  office: ReviewSubmission,
  doors: Channel<true, never>,
  jobs: ReviewJobs["Service"],
  cancels: ReturnType<typeof reviewCancellation>
) =>
  Effect.fn("Review.command")(function* command<A, E>(
    sealId: SealId,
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
      reviewJob(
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
            reviewJob(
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

export const reviewCancellation = () => {
  const cancellationLatches = MutableHashMap.empty<
    RequestId,
    Deferred.Deferred<true>
  >();

  return {
    forget: (requestId: RequestId) =>
      MutableHashMap.remove(cancellationLatches, requestId),
    latchOf: (requestId: RequestId) =>
      MutableHashMap.get(cancellationLatches, requestId),
    register: (requestId: RequestId, latch: Deferred.Deferred<true>) => {
      MutableHashMap.set(cancellationLatches, requestId, latch);
    },
    trip: (requestId: RequestId) =>
      Effect.suspend(() => {
        const latch = Option.getOrUndefined(
          MutableHashMap.get(cancellationLatches, requestId)
        );

        return latch ? Deferred.succeed(latch, true) : Effect.void;
      }).pipe(Effect.asVoid),
  };
};

export const forgetReviewLatch =
  (cancels: ReturnType<typeof reviewCancellation>) =>
  (requestId: RequestId | undefined) =>
    Effect.sync(() => {
      if (requestId !== undefined) {
        cancels.forget(requestId);
      }
    });

export const reviewJobs = () => {
  const door = new Map<RequestId, DoorJob>();

  return {
    discardQueued: (requestId: RequestId) => door.delete(requestId),
    queue: (requestId: RequestId, job: DoorJob) => {
      door.set(requestId, job);
    },
    take: (requestId: RequestId) =>
      Effect.sync(() => {
        const job = door.get(requestId);
        door.delete(requestId);

        return Option.fromNullishOr(job);
      }),
  };
};

export class ReviewJobs extends Context.Service<
  ReviewJobs,
  ReturnType<typeof reviewJobs>
>()("directorate/ReviewJobs") {}

export const reviewDesk = (
  cancels: ReturnType<typeof reviewCancellation>,
  line: (answer: typeof LineAnswerSchema.Type) => Effect.Effect<void>
) => ({ cancel: cancels.trip, line });

export class ReviewDesk extends Context.Service<
  ReviewDesk,
  ReturnType<typeof reviewDesk>
>()("directorate/ReviewDesk") {}
