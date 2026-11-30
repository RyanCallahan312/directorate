import { createEffectLogic } from "@xstate/effect";

import { PumpDesk } from "../desk.ts";
import { AttemptSchema, HolderSchema } from "../protocol.ts";

export const attemptLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.attempt(input.holder)),
  schemas: { input: HolderSchema, output: AttemptSchema },
});
