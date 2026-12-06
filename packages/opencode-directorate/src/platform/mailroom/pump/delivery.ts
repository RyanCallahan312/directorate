import { sendAndAwait, waitFor } from "@xstate/effect";
import { Cause, Deferred, Effect, Option, Ref } from "effect";
import type { AnyActorLogic } from "xstate";

import { withActor } from "#platform/mailroom/pump/handle.ts";
import type { PumpHandle } from "#platform/mailroom/pump/handle.ts";
import {
  Freshness,
  isFresh,
  isTell,
  OfferOutcome,
  SettledSchema,
} from "#platform/mailroom/pump/protocol.ts";
import type { Offer, Settled } from "#platform/mailroom/pump/protocol.ts";
import type { PumpBindings } from "#platform/mailroom/pump/runtime.ts";
import type { RequestId } from "#platform/mailroom/reply-channel.ts";
import {
  MailroomClosed,
  NotAdmitted,
  WriterStopped,
} from "#platform/mailroom/request-failures.ts";

export const settleOne = <TLogic extends AnyActorLogic, K, HE>(
  handle: PumpHandle<TLogic, K, HE>,
  id: RequestId,
  outcome: Settled
) =>
  Effect.suspend(() => {
    const { claim } = handle;
    const envelope = handle.envelopes.take(id);

    if (!envelope) {
      return Effect.void;
    }

    const { done } = envelope;

    return SettledSchema.match(outcome, {
      Answered: (answer) => Deferred.succeed(done, answer),
      Cancelled: () => Deferred.interrupt(done),
      Delivered: (delivery) => Deferred.succeed(done, delivery),
      Failed: () =>
        Deferred.failCause(
          done,
          Option.getOrElse(Ref.getUnsafe(handle.failure), () =>
            Cause.fail(new MailroomClosed({ key: claim }))
          )
        ),
      NotAdmitted: () =>
        Deferred.fail(done, new NotAdmitted({ key: claim, requestId: id })),
      Rehydrate: (retry) => Deferred.succeed(done, retry),
      Requeue: (retry) => Deferred.succeed(done, retry),
      WriterStopped: () =>
        Deferred.fail(done, new WriterStopped({ key: claim })),
    });
  }).pipe(Effect.uninterruptible);

export const awaitAnswer = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>,
  id: RequestId
) => {
  const { handle } = bindings;
  const useWriter = withActor(handle);

  return Effect.suspend(() => {
    const envelope = handle.envelopes.get(id);

    if (!envelope) {
      return Effect.succeed(true);
    }

    return useWriter(
      () => envelope.replied,
      (actor) =>
        Effect.raceFirst(
          envelope.reply.pipe(Effect.as(true)),
          waitFor(actor, () => false).pipe(
            Effect.catchTag("ActorStoppedError", () => Effect.void),
            Effect.andThen(envelope.replied)
          )
        )
    );
  });
};

export const cancelCommand = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>,
  id: RequestId
) => {
  const { handle, liveActor, spec } = bindings;

  return Effect.sync(() => {
    for (const actor of Option.toArray(liveActor(handle))) {
      actor.send(spec.cancel(id));
    }
  });
};

export const refreshWriter = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>,
  id: RequestId
) => {
  const { handle, idle, spec } = bindings;
  const useWriter = withActor(handle);

  return useWriter(
    () => Effect.succeed(Freshness.WriterStoppedDuringRefresh),
    (actor) =>
      Effect.gen(function* adopt() {
        if (!handle.envelopes.has(id)) {
          return Freshness.RefreshRejected;
        }

        const changed = spec.stale
          ? yield* spec.stale(handle.key, actor)
          : Option.none();

        if (Option.isNone(changed)) {
          return Freshness.Current;
        }

        const adopted = yield* sendAndAwait(actor, changed.value).pipe(
          Effect.as(Freshness.Current),
          Effect.catchTags({
            ActorStoppedError: () =>
              Effect.succeed(Freshness.WriterStoppedDuringRefresh),
            EventRejectedError: () => Effect.succeed(Freshness.RefreshRejected),
          })
        );

        if (isFresh(adopted)) {
          yield* idle(actor);
        }

        return adopted;
      })
  );
};

export const offerEnvelope = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>,
  id: RequestId
) => {
  const { handle, spec } = bindings;
  const useWriter = withActor(handle);

  return Effect.suspend((): Effect.Effect<Offer> => {
    const envelope = handle.envelopes.get(id);

    if (!envelope) {
      return Effect.succeed(OfferOutcome.Ignored);
    }

    return useWriter<Offer>(
      () => Effect.succeed(OfferOutcome.StoppedBeforeAdmission),
      (actor) =>
        Option.match(envelope.event(), {
          onNone: (): Effect.Effect<Offer> => Effect.succeed(OfferOutcome.Told),
          onSome: (event): Effect.Effect<Offer> => {
            if (isTell(envelope.kind)) {
              return sendAndAwait(actor, event).pipe(
                Effect.as(OfferOutcome.Told),
                Effect.catchTags({
                  ActorStoppedError: () => Effect.succeed(OfferOutcome.Told),
                  EventRejectedError: () => Effect.succeed(OfferOutcome.Told),
                })
              );
            }

            const stopped = () =>
              Effect.succeed(
                spec.acceptedNow(actor) === id
                  ? OfferOutcome.Admitted
                  : OfferOutcome.StoppedBeforeAdmission
              );

            if (!spec.running(actor)) {
              return stopped();
            }

            return spec.receipt(sendAndAwait(actor, event)).pipe(
              Effect.map(({ accepted, busy }) => {
                if (accepted === id) {
                  return OfferOutcome.Admitted;
                }

                return busy ? OfferOutcome.WriterBusy : OfferOutcome.Ignored;
              }),
              Effect.catchTags({
                ActorStoppedError: stopped,
                EventRejectedError: () =>
                  Effect.succeed(OfferOutcome.EventRejected),
              })
            );
          },
        })
    );
  });
};

export const settleEnvelopes = <TLogic extends AnyActorLogic, K, HE, HR>(
  bindings: PumpBindings<TLogic, K, HE, HR>,
  ids: readonly RequestId[],
  outcome: Settled
) => {
  const { handle } = bindings;

  return Effect.forEach(ids, (id) => settleOne(handle, id, outcome), {
    concurrency: 1,
    discard: true,
  });
};
