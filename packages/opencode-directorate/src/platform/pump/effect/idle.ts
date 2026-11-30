import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { PumpDesk } from "../desk.ts";
import { IdleInputSchema, IdSchema } from "../protocol.ts";

export const idleLogic = createEffectLogic({
  effect: ({ input }) =>
    PumpDesk.use((desk) => desk.idle(input.capped)).pipe(
      Effect.as({ id: input.id })
    ),
  schemas: { input: IdleInputSchema, output: IdSchema },
});
