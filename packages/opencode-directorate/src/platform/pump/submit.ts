import { Deferred, Effect } from "effect";
import type { Option } from "effect";
import type { AnyActorLogic, EventFromLogic } from "xstate";

import { WriterStopped } from "../mailroom/request-failures.ts";
import type {
  MailroomError,
  MailroomClosed,
} from "../mailroom/request-failures.ts";
import type { RequestId } from "../reply-channel.ts";
import { envelopeOf } from "./envelopes.ts";
import { sendToPump } from "./handle.ts";
import type { PumpHandle } from "./handle.ts";
import {
  isResubmit,
  isResubmitted,
  Resubmit,
  resubmission,
} from "./protocol.ts";
import type { KindSchema, Settled } from "./protocol.ts";

/** How often a command is moved to a fresh Pump after the one it queued on stopped before it ran. */
const REQUEUES = 3;

const retryUnserved = <A, E>(attempt: Effect.Effect<A, E | Resubmit>) =>
  Effect.suspend(() => {
    // Two budgets, spent independently: a requeue does not use up the rehydrate, nor the reverse.
    const left = { rehydrate: 1, requeue: REQUEUES };

    return attempt.pipe(
      Effect.retry({
        while: (error) => {
          if (!isResubmit(error) || left[error.reason] === 0) {
            return false;
          }

          left[error.reason] -= 1;

          return true;
        },
      }),
      Effect.catchIf(isResubmit, ({ key: claim }) =>
        Effect.fail(new WriterStopped({ key: claim }))
      )
    );
  });

export const submitOnPump = <TLogic extends AnyActorLogic, K, HE>(
  pumpFor: (key: K) => Effect.Effect<PumpHandle<TLogic, K, HE>, MailroomClosed>,
  counted: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
) => {
  type Handle = PumpHandle<TLogic, K, HE>;

  /**
   * Queues one entry on the key's Pump and waits for how it ends for its caller, with the Pump it ended on. A Pump
   * that stopped before it ran the entry hands it to a fresh one; an actor that stopped before admitting it is
   * hydrated again, once. Interrupting the caller takes the entry out of the queue, or marks the one in hand (an
   * admitted command hears its family's cancel).
   */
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
          sendToPump(handle.pump, { id: requestId, kind, type: "ENVELOPE" });

          return Deferred.await(envelope.done).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                sendToPump(handle.pump, { id: requestId, type: "CANCEL" });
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
