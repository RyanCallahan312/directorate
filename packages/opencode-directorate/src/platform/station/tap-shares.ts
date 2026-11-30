import { Cause, Context, Duration, Effect, Option, Schema } from "effect";
import type { Scope } from "effect";

import { StationTap, TappedAt } from "./duties.ts";
import { SHARE_DEADLINE, ShareSchema } from "./protocol.ts";
import type { HostEvent, Share } from "./protocol.ts";

export class TapScope extends Context.Service<TapScope, Scope.Scope>()(
  "directorate/TapScope"
) {}

/** How a share is named in the log. */
const SHARE_NAMES = Schema.Record(ShareSchema, Schema.String).make({
  review: "review",
  ship: "ship loop",
});

const decodeType = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.String })
);

const missed = (share: Share, event: HostEvent) =>
  TapScope.use((scope) =>
    StationTap.use((duties) => duties.missed(share, event)).pipe(
      Effect.forkIn(scope),
      Effect.asVoid
    )
  );

/**
 * How long one share of one event (the ship loop's, or the review's) may hold the tap. Past it, the share is cancelled
 * and its aggregates are marked to reconcile from the host's record, so one busy aggregate never stalls every other's.
 */
/**
 * One share of `event`, bounded by `deadline` (SHARE_DEADLINE unless less is left): a failure or an overrun marks
 * what it touched to reconcile.
 */
export const shared = <R>(
  share: Share,
  event: HostEvent,
  effect: Effect.Effect<void, unknown, R>,
  deadline: Duration.Duration = SHARE_DEADLINE
) =>
  effect.pipe(
    Effect.timeout(deadline),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning(
          `[directorate] the ${SHARE_NAMES[share]}'s share of a ${Option.match(
            decodeType(event),
            { onNone: () => "session", onSome: ({ type }) => type }
          )} event failed or ran past ${Duration.format(deadline)}; it reconciles from the host's record`,
          cause
        ).pipe(Effect.andThen(missed(share, event)))
    )
  );

export const applyReviewShare = (event: HostEvent, location: string) =>
  StationTap.use((duties) => duties.apply(event)).pipe(
    Effect.provideService(TappedAt, Option.some(location))
  );
