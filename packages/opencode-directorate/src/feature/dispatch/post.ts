import { Duration, Effect, Exit, Option } from "effect";

import { warnUnlessInterrupted } from "../../platform/error.ts";
import { beforeHookDeadline } from "../../platform/platform.ts";
import type { Revision } from "../../seal/door.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { BackgroundWrite } from "../../seal/seal.ts";
import type { DoorReview, ReviewDoor } from "../../seal/seal.ts";

const nothingAfter = () => Effect.void;

export const hookWrite = <T extends Revision<unknown>, E>(
  ports: Pick<ReviewDoor["Service"], "post">,
  sealId: SealId,
  label: string,
  transition: (review: DoorReview) => Effect.Effect<T, E>,
  after: (out: T["out"] | undefined) => Effect.Effect<void> = nothingAfter
) =>
  ports.post(sealId, BackgroundWrite.make({}), transition, (exit) =>
    Exit.match(exit, {
      onFailure: (cause) =>
        Effect.failCause(cause).pipe(warnUnlessInterrupted(label)),
      onSuccess: after,
    })
  );

export const awaitPostedWrite = <A, E>(write: Effect.Effect<A, E>) =>
  write.pipe(
    Effect.asSome,
    beforeHookDeadline("the review"),
    Effect.orElseSucceed(() => Option.none<A>())
  );

const TAP_WRITE_WAIT = Duration.seconds(10);

export const tapWrite = <T extends Revision<unknown>, E>(
  ports: Pick<ReviewDoor["Service"], "post">,
  sealId: SealId,
  label: string,
  transition: (review: DoorReview) => Effect.Effect<T, E>,
  after: (out: T["out"] | undefined) => Effect.Effect<void> = nothingAfter
) =>
  hookWrite(ports, sealId, label, transition, after).pipe(
    Effect.flatMap(({ afterHandled }) =>
      afterHandled.pipe(
        Effect.exit,
        Effect.timeoutOption(TAP_WRITE_WAIT),
        Effect.asVoid
      )
    )
  );
