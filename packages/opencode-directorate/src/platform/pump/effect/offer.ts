import { createEffectLogic } from "@xstate/effect";

import { PumpDesk } from "../desk.ts";
import { IdSchema } from "../protocol.ts";

export const offerLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.offer(input.id)),
  schemas: { input: IdSchema },
});
