import { Effect, Option } from "effect";

import type { SessionId } from "../../platform/host-id.ts";
import type { MailroomError } from "../../platform/platform.ts";
import { isRecoveryWake } from "../../seal/door.ts";
import type { Quiet, Revision, ToolCall, Writer } from "../../seal/door.ts";
import type { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type {
  DoorReview,
  DoorStepError,
  sessionsBase,
} from "../../seal/seal.ts";
import { finished } from "./door.ts";
import type { submitReviewCommand } from "./door.ts";
import { InnerDoor } from "./inner-door.ts";

type DoorError = DoorStepError | MailroomError;

export const reviewMutation = (
  base: Effect.Success<typeof sessionsBase>,
  command: ReturnType<typeof submitReviewCommand>
) => {
  function mutate<T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: Quiet,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ): Effect.Effect<T["out"] | undefined, DoorError | E, R>;
  function mutate<T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: Writer,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ): Effect.Effect<T["out"], DoorError | E, R>;
  function mutate<T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: Writer,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ) {
    return Effect.gen(function* door() {
      const inner = yield* InnerDoor;
      const wake = isRecoveryWake(writer);

      if (inner.holds(sealId)) {
        const body = Effect.gen(function* inline() {
          const staged = yield* base.stage(sealId, writer, transition);
          yield* inner.recordCommit(yield* base.commit(sealId, staged));

          return staged.revision?.out;
        });

        return yield* wake ? Effect.uninterruptible(body) : body;
      }

      const caller = yield* Effect.context<R>();

      return yield* command(sealId, wake, (guard) =>
        Effect.gen(function* transact() {
          const staged = yield* guard(
            base.stage(sealId, writer, (review) =>
              transition(review).pipe(Effect.provideContext(caller))
            )
          );

          if (Option.isNone(staged)) {
            return finished(undefined, "cancelled");
          }

          const committed = yield* base.commit(sealId, staged.value);
          const { revision } = staged.value;

          return finished(
            revision?.out,
            revision?.report === undefined ? "revised" : "filed",
            committed
          );
        })
      );
    });
  }

  return mutate;
};

export const reviewReads = (
  base: Effect.Success<typeof sessionsBase>,
  local: (id: SealId) => Effect.Effect<Option.Option<Seal | undefined>>
) => {
  const committed = (sealId: SealId) =>
    Effect.gen(function* committedSeal() {
      const held = (yield* local(sealId)).pipe(
        Option.flatMap(Option.fromNullishOr)
      );

      return Option.isSome(held) ? held.value : yield* base.store.load(sealId);
    });

  const sealFor = (sessionID: SessionId, sealId: SealId) =>
    committed(sealId).pipe(
      Effect.flatMap((seal) => base.attend(sessionID, seal))
    );

  const read = <A, E, R>(
    sealId: SealId,
    call: ToolCall,
    body: (seal: Seal) => Effect.Effect<A, E, R>
  ) =>
    Effect.gen(function* lockless() {
      const seal = yield* base.attend(
        call.actor.session,
        yield* committed(sealId)
      );

      yield* base.admitted(seal, call);

      return yield* body(seal);
    });

  return { read, sealFor };
};
