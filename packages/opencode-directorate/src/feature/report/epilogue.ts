import { Effect } from "effect";

import { warnUnlessInterrupted } from "../../platform/error.ts";
import type { Seal } from "../../seal/record.ts";
import { SessionMarkers } from "../../seal/seal.ts";

export const epilogue = Effect.fn("Directorate.epilogue")(function* epilogue(
  seal: Seal
) {
  const markers = yield* SessionMarkers;

  yield* markers
    .close(seal)
    .pipe(
      warnUnlessInterrupted(`closing the sessions of the filed ${seal.id}`)
    );
});
