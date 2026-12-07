import { Deferred, Effect, Option, Ref } from "effect";
import type { AnyActorLogic, EventFromLogic } from "xstate";

import { settleOne } from "#platform/mailroom/pump/delivery.ts";
import { envelopeOf } from "#platform/mailroom/pump/envelopes.ts";
import { send } from "#platform/mailroom/pump/handle.ts";
import type { PumpHandle } from "#platform/mailroom/pump/handle.ts";
import {
  isResubmit,
  isResubmitted,
  Resubmit,
  resubmission,
  Settlement,
} from "#platform/mailroom/pump/protocol.ts";
import type { KindSchema, Settled } from "#platform/mailroom/pump/protocol.ts";
import type { RequestId } from "#platform/mailroom/reply-channel.ts";
import { WriterStopped } from "#platform/mailroom/request-failures.ts";
import type {
  MailroomError,
  MailroomClosed,
} from "#platform/mailroom/request-failures.ts";

const REQUEUES = 3;

const retryUnserved = <A, E>(attempt: Effect.Effect<A, E | Resubmit>) =>
  Ref.make({ rehydrate: 1, requeue: REQUEUES }).pipe(
    Effect.flatMap((budget) =>
      attempt.pipe(
        Effect.retry({
          while: (error) =>
            isResubmit(error)
              ? Ref.modify(budget, (left) =>
                  left[error.reason] > 0
                    ? [
                        true,
                        { ...left, [error.reason]: left[error.reason] - 1 },
                      ]
                    : [false, left]
                )
              : Effect.succeed(false),
        }),
        Effect.catchIf(isResubmit, ({ key: claim }) =>
          Effect.fail(new WriterStopped({ key: claim }))
        )
      )
    )
  );

export const submitOnPump = <TLogic extends AnyActorLogic, K, HE>(
  pumpFor: (key: K) => Effect.Effect<PumpHandle<TLogic, K, HE>, MailroomClosed>,
  counted: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
) => {
  type Handle = PumpHandle<TLogic, K, HE>;

  return (
    key: K,
    kind: typeof KindSchema.Type,
    event: () => Option.Option<EventFromLogic<TLogic>>,
    requestId: RequestId,
    replied: Effect.Effect<boolean>,
    reply: Effect.Effect<void>
  ) => {
    const attempt: Effect.Effect<
      readonly [Settled, Handle],
      HE | MailroomError | Resubmit
    > = pumpFor(key).pipe(
      Effect.flatMap((handle) =>
        Effect.suspend(() => {
          const envelope = envelopeOf<EventFromLogic<TLogic>, HE>(
            kind,
            event,
            replied,
            reply
          );

          handle.envelopes.set(requestId, envelope);
          send(handle, { id: requestId, kind, type: "ENVELOPE" });

          const settled = Deferred.await(envelope.done);

          const afterStop = Deferred.await(handle.stopped).pipe(
            Effect.andThen(Ref.get(handle.failure)),
            Effect.flatMap((failure) =>
              settleOne(
                handle,
                requestId,
                Option.isSome(failure)
                  ? Settlement.Failed
                  : Settlement.WriterStopped
              )
            ),
            Effect.andThen(settled)
          );

          return Effect.raceFirst(settled, afterStop).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                send(handle, { id: requestId, type: "CANCEL" });
              })
            ),
            Effect.flatMap((outcome) =>
              isResubmitted(outcome)
                ? Effect.fail(
                    new Resubmit({
                      key: handle.claim,
                      reason: resubmission(outcome),
                    })
                  )
                : Effect.succeed([outcome, handle] as const)
            )
          );
        })
      )
    );

    return counted(retryUnserved(attempt));
  };
};
