import { createEffectLogic } from "@xstate/effect";
import { Cause, DateTime, Duration, Effect, Exit, Fiber, Option } from "effect";

import { StationTap } from "./duties.ts";
import {
  MarkedSubscriptionSchema,
  MarkSubscriptionSchema,
  SHARE_DEADLINE,
} from "./protocol.ts";
import { openReplayWindowAt, remainingReplay, replay } from "./replay.ts";
import { TapScope } from "./tap-shares.ts";
import { superseded, tapping } from "./taps.ts";

/** Reports faults even when the scope interrupts the worker, without recovering cancellation. */
const recoverReconciliation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
        ? Effect.logWarning(
            "[directorate] could not reconcile after the event stream",
            exit.cause
          )
        : Effect.void
    ),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      () => Effect.undefined
    )
  );

const markGapThenReplay = (input: typeof MarkSubscriptionSchema.Type) =>
  Effect.gen(function* markThenReplay() {
    const duties = yield* StationTap;
    const scope = yield* TapScope;
    const until = openReplayWindowAt(yield* DateTime.now);

    const gap = yield* duties
      .gap(input.resubscribed)
      .pipe(
        recoverReconciliation,
        Effect.forkIn(scope, { startImmediately: true })
      );

    const left = remainingReplay(until, yield* DateTime.now);

    const marked = yield* Fiber.join(gap).pipe(
      Effect.timeoutOption(Duration.millis(Math.max(0, left)))
    );

    if (Option.isNone(marked)) {
      yield* Effect.logWarning(
        `[directorate] reconciling after the event stream ran past ${Duration.format(SHARE_DEADLINE)}; it goes on behind the stream, and the owed events wait for the next event`
      );
    }

    return yield* replay(input.location, until).pipe(
      Effect.as(until),
      recoverReconciliation
    );
  });

export const markLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* mark() {
      const replaced = yield* tapping(input.location, input.activation).pipe(
        Effect.map(() => superseded(input.location, input.activation)),
        recoverReconciliation
      );

      if (replaced !== false) {
        return { item: input.item, window: undefined };
      }

      const window = yield* markGapThenReplay(input);

      return { item: input.item, window };
    }),
  schemas: { input: MarkSubscriptionSchema, output: MarkedSubscriptionSchema },
});
