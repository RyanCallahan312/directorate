import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { PumpDesk } from "../desk.ts";
import { IdSchema, OfferResultSchema } from "../protocol.ts";

export const offerLogic = createEffectLogic({
  effect: ({ input }) =>
    PumpDesk.use((desk) => desk.offer(input.id)).pipe(
      Effect.map((outcome) => ({ id: input.id, outcome }))
    ),
  schemas: { input: IdSchema, output: OfferResultSchema },
});
