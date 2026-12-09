import { Effect } from "effect";

import { PrepSessions } from "#dispatch/dispatch.ts";
import { warnUnlessInterrupted } from "#platform/error.ts";
import { SessionMarkers } from "#review/session-ports.ts";
import type { Seal } from "#seal/record.ts";

export const epilogue = Effect.fn("Directorate.epilogue")(function* epilogue(
  seal: Seal
) {
  const markers = yield* SessionMarkers;
  const prep = yield* PrepSessions;

  yield* markers
    .close(seal)
    .pipe(
      warnUnlessInterrupted(`closing the sessions of the filed ${seal.id}`)
    );

  yield* prep
    .release(seal)
    .pipe(
      warnUnlessInterrupted(
        `releasing the prep sessions of the filed ${seal.id}`
      )
    );
});
