import { DateTime, Duration, Effect } from "effect";

import { oweAgain, takeOwed } from "../owed-events.ts";
import { SHARE_DEADLINE } from "./protocol.ts";
import { applyReviewShare, shared } from "./tap-shares.ts";

export const openReplayWindowAt = (sample: DateTime.Utc) =>
  DateTime.addDuration(sample, SHARE_DEADLINE);

export const replayUntil = (
  window: DateTime.Utc | undefined,
  sample: DateTime.Utc
) =>
  window !== undefined && DateTime.isLessThanOrEqualTo(sample, window)
    ? window
    : openReplayWindowAt(sample);

export const remainingReplay = (window: DateTime.Utc, sample: DateTime.Utc) =>
  DateTime.toEpochMillis(window) - DateTime.toEpochMillis(sample);

export const replay = (location: string, window: DateTime.Utc) =>
  Effect.gen(function* replaying() {
    const owed = yield* takeOwed(location);
    let handled = 0;

    yield* Effect.gen(function* applyOwedInOrder() {
      while (handled < owed.length) {
        const left = remainingReplay(window, yield* DateTime.now);
        const entry = owed[handled];

        if (left <= 0 || entry === undefined) {
          return;
        }

        yield* shared(
          "review",
          entry.event,
          applyReviewShare(entry.event, location),
          Duration.min(SHARE_DEADLINE, Duration.millis(left))
        );

        handled += 1;
      }
    }).pipe(
      Effect.ensuring(Effect.suspend(() => oweAgain(owed.slice(handled))))
    );
  });
