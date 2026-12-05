import { Cause, Context, Deferred, Effect, Exit, Option, Schema } from "effect";

import { reviewClaim, WriterStopped } from "../../platform/platform.ts";
import type { MailroomError, RequestId } from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { openReview as commitInitialSealAndLedger } from "../../seal/seal.ts";
import type { Opened } from "../../seal/seal.ts";
import { commitResult, latched } from "./door.ts";
import type { reviewCancellation, reviewJobs } from "./door.ts";
import type { DoorJob } from "./protocol.ts";

type CaptureAttempt<A, E, R = never> = Effect.Effect<Opened<A>, E, R>;

class CaptureCancelled extends Schema.TaggedError<
  CaptureCancelled,
  { readonly brand: unique symbol }
>()("CaptureCancelled", {}) {}

const captureReply = <A, E>(
  id: SealId,
  exit: Exit.Exit<{ readonly out: A }, E>
) =>
  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
    ? Exit.fail(new WriterStopped({ key: reviewClaim(id) }))
    : exit.pipe(Exit.map(({ out }) => out));

const makeCaptureJob = <A, E>(
  store: Records["Service"],
  id: SealId,
  attempt: CaptureAttempt<A, E>,
  cancel: Deferred.Deferred<true>,
  forgetLatch: () => void
) => {
  const commitCapture = (
    restore: <X, EX, RX>(
      effect: Effect.Effect<X, EX, RX>
    ) => Effect.Effect<X, EX, RX>
  ) =>
    commitInitialSealAndLedger(
      id,
      Effect.gen(function* prepareUntilCancelled() {
        const preparedPair = yield* restore(latched(cancel)(attempt));

        return Option.isSome(preparedPair)
          ? preparedPair.value
          : yield* new CaptureCancelled({});
      })
    ).pipe(Effect.provideService(Records, store));

  return Effect.gen(function* captureJob() {
    const reply = yield* Deferred.make<
      A,
      Effect.Error<ReturnType<typeof commitCapture>> | WriterStopped
    >();

    const job: DoorJob = Effect.uninterruptibleMask((restore) =>
      commitCapture(restore).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.gen(function* answered() {
            yield* Deferred.done(reply, captureReply(id, exit));
            forgetLatch();

            return yield* Exit.match(exit, {
              onFailure: () => commitResult(),
              onSuccess: ({ seal, version }) => commitResult({ seal, version }),
            });
          })
        )
      )
    );

    return { job, reply };
  });
};

export const reviewCapture = <
  ReachFailure extends
    | MailroomError
    | Effect.Error<ReturnType<Records["Service"]["open"]>>,
>(
  store: Records["Service"],
  jobs: ReturnType<typeof reviewJobs>,
  cancels: ReturnType<typeof reviewCancellation>,
  pending: ReturnType<typeof pendingCaptures>,
  nextRequest: (kind: string) => RequestId,
  awaitWriterEnd: (id: SealId) => Effect.Effect<void, ReachFailure>
) => {
  const capture = Effect.fn("Review.capture")(function* capture<A, E, R>(
    id: SealId,
    deferredAttempt: CaptureAttempt<A, E, R>,
    latch?: Deferred.Deferred<true>
  ) {
    const caller = yield* Effect.context<R>();
    const cancel = latch ?? (yield* Deferred.make<true>());
    const requestId = nextRequest("capture");

    const { job, reply } = yield* makeCaptureJob(
      store,
      id,
      Effect.provideContext(deferredAttempt, caller),
      cancel,
      () => {
        cancels.forget(requestId);
      }
    );

    jobs.queue(requestId, job);
    cancels.register(requestId, cancel);
    pending.set(id, requestId);

    const replyAtWriterEnd = Effect.gen(function* replyAtWriterEnd() {
      yield* awaitWriterEnd(id);

      if (!(yield* Deferred.isDone(reply))) {
        return yield* new WriterStopped({ key: reviewClaim(id) });
      }

      return yield* Deferred.await(reply);
    });

    const discardUnstartedCapture = Effect.sync(() => {
      pending.delete(id);

      if (jobs.discardQueued(requestId)) {
        cancels.forget(requestId);
      }
    });

    return yield* Effect.raceFirst(
      Deferred.await(reply),
      replyAtWriterEnd
    ).pipe(
      Effect.onInterrupt(() => Deferred.succeed(cancel, true)),
      Effect.ensuring(discardUnstartedCapture)
    );
  });

  return { capture };
};

export class ReviewCapture extends Context.Service<
  ReviewCapture,
  ReturnType<typeof reviewCapture>
>()("directorate/ReviewCapture") {}

export const pendingCaptures = () => {
  const capture = new Map<SealId, RequestId>();

  const take = (sealId: SealId) => {
    const requestId = capture.get(sealId);
    capture.delete(sealId);

    return requestId;
  };

  return {
    delete: (sealId: SealId) => capture.delete(sealId),
    set: (sealId: SealId, requestId: RequestId) =>
      capture.set(sealId, requestId),
    take,
  };
};
