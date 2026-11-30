import { createEffectLogic } from "@xstate/effect";

import { PumpDesk } from "../desk.ts";
import { IdSchema } from "../protocol.ts";

export const answerLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.answer(input.id)),
  schemas: { input: IdSchema },
});
