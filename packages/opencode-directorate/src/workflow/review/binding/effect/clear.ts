import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { SessionHints } from "../../../../platform/platform.ts";
import { SessionMarkers as BureauSessionMarkers } from "../../../../seal/seal.ts";
import {
  ClearInputSchema,
  ClearedPrefixSchema,
  markerTimeout,
} from "../protocol.ts";

export const clearLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* clear() {
      const markers = yield* BureauSessionMarkers;
      const hints = yield* SessionHints;

      yield* Effect.forEach(
        input.clears,
        (seal) =>
          hints
            .dropSealHint(input.session, seal)
            .pipe(
              Effect.andThen(
                markers
                  .removeMarkerIf(input.session, seal)
                  .pipe(Effect.timeoutOption(markerTimeout))
              )
            ),
        { discard: true }
      );

      return input.clears.length;
    }).pipe(Effect.uninterruptible),
  schemas: { input: ClearInputSchema, output: ClearedPrefixSchema },
});
