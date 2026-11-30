import { createEffectLogic } from "@xstate/effect";

import { PumpDesk } from "../desk.ts";
import { IdSchema } from "../protocol.ts";

export const checkFreshness = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.fresh(input.id)),
  schemas: { input: IdSchema },
});
