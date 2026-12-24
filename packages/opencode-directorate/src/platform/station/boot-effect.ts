import { createEffectLogic } from "@xstate/effect";
import { Duration, Effect, Schema } from "effect";

import {
  CLOSE_DEADLINE,
  Mailroom,
  MailroomClosed,
} from "#platform/mailroom.ts";
import { StationBoot } from "#platform/station/duties.ts";
import { StationNotReady } from "#platform/station/protocol.ts";

const stillStandingDown = new StationNotReady({
  message: `The last stand-down was still draining after ${Duration.format(CLOSE_DEADLINE)}: a writer of it has not stopped yet.`,
});

export const bootLogic = createEffectLogic({
  effect: Effect.gen(function* boot() {
    const mailroom = yield* Mailroom;
    const duties = yield* StationBoot;

    const opened = yield* mailroom.opened.pipe(
      Effect.timeoutOrElse({
        duration: CLOSE_DEADLINE,
        orElse: () => Effect.fail(stillStandingDown),
      })
    );

    if (!opened) {
      return yield* new MailroomClosed({});
    }

    yield* duties.boot;

    return yield* Effect.undefined;
  }).pipe(
    Effect.tapCause((cause) =>
      Effect.logWarning(
        "[directorate] the boot scan failed; it runs again in 15 seconds",
        cause
      )
    )
  ),
  schemas: { output: Schema.Void },
});
