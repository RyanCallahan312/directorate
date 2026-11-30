import { createEffectLogic } from "@xstate/effect";
import { Effect, Schema } from "effect";

import { ShipDesk } from "../logic.ts";
import { JobInputSchema } from "../protocol.ts";

/** Removes the ship's record and answers the job. */
export const dropped = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.drop(input.sessionID).pipe(
        Effect.exit,
        Effect.flatMap((exit) => desk.finish(input.job, exit)),
        Effect.uninterruptible
      )
    ),
  schemas: { input: JobInputSchema, output: Schema.Void },
});
