import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { PumpDesk } from "../desk.ts";
import { FreshResultSchema, IdSchema } from "../protocol.ts";

export const checkFreshness = createEffectLogic({
  effect: ({ input }) =>
    PumpDesk.use((desk) => desk.fresh(input.id)).pipe(
      Effect.map((outcome) => ({ id: input.id, outcome }))
    ),
  schemas: { input: IdSchema, output: FreshResultSchema },
});
