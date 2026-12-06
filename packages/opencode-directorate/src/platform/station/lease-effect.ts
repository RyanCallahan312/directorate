import { createEffectLogic } from "@xstate/effect";
import { Cause, Effect, Fiber, Option, Schema, Scope } from "effect";

import { CLOSE_DEADLINE, Mailroom } from "#platform/mailroom.ts";
import { StationLease } from "#platform/station/duties.ts";
import {
  closeLeaseScope,
  HeldLeaseScope,
} from "#platform/station/lease-scope.ts";
import {
  isLeased,
  LeaseGuardInputSchema,
  standbyWithoutLeaseHolder,
  OutcomeSchema,
  StandingSchema,
  StationAddressSchema,
  Unavailable,
} from "#platform/station/protocol.ts";
import { untapping } from "#platform/station/taps.ts";

export const acquireLogic = createEffectLogic({
  effect: Effect.gen(function* acquire() {
    const duties = yield* StationLease;
    const mailroom = yield* Mailroom;
    const holding = yield* HeldLeaseScope;
    const scope = yield* holding.open;

    const outcome = yield* duties.acquire.pipe(
      Scope.provide(scope),
      Effect.catchCause((cause) =>
        Effect.succeed(Unavailable.make({ message: Cause.pretty(cause) }))
      )
    );

    if (isLeased(outcome)) {
      yield* holding.retain(scope);
      yield* mailroom.resume;
    } else {
      yield* closeLeaseScope(scope);
    }

    return outcome;
  }),
  schemas: { output: OutcomeSchema },
});

export const guardLogic = createEffectLogic({
  effect: ({ input }) => StationLease.use((duties) => duties.lost(input.lease)),
  schemas: { input: LeaseGuardInputSchema, output: Schema.Void },
});

export const deposeLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* depose() {
      const mailroom = yield* Mailroom;
      const holding = yield* HeldLeaseScope;
      const duties = yield* StationLease;

      yield* Effect.logWarning(
        "[directorate] this server lost its lease: every writer stops until it holds the lease again"
      );
      yield* untapping(input.location, input.activation);

      const lease = yield* holding.surrender;

      const standDownOwnedByActivation = yield* mailroom.detach(
        mailroom.suspend.pipe(
          Effect.andThen(
            Option.match(lease, {
              onNone: () => Effect.void,
              onSome: closeLeaseScope,
            })
          ),
          Effect.uninterruptible
        )
      );

      const done = yield* Fiber.join(standDownOwnedByActivation).pipe(
        Effect.timeoutOption(CLOSE_DEADLINE)
      );

      if (Option.isNone(done)) {
        yield* Effect.logWarning(
          "[directorate] standing down took longer than 30 seconds; the lease is given up once the last writer stops"
        );
      }

      const holder = yield* duties.holder.pipe(
        Effect.orElseSucceed(() => Option.none())
      );

      return Option.getOrElse(holder, () => standbyWithoutLeaseHolder);
    }),
  schemas: { input: StationAddressSchema, output: StandingSchema },
});

export const drainLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* drain() {
      const mailroom = yield* Mailroom;

      yield* untapping(input.location, input.activation);
      yield* mailroom.fence;
      yield* mailroom.drained.pipe(Effect.timeoutOption(CLOSE_DEADLINE));
    }),
  schemas: { input: StationAddressSchema, output: Schema.Void },
});
