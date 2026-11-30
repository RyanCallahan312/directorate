import { Cause, Context, Duration, Effect, Option, Schema } from "effect";
import type { Scope } from "effect";

import { StationTap, TappedAt } from "./duties.ts";
import { SHARE_DEADLINE, ShareSchema } from "./protocol.ts";
import type { HostEvent, Share } from "./protocol.ts";

export class TapScope extends Context.Service<TapScope, Scope.Scope>()(
  "directorate/TapScope"
) {}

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
