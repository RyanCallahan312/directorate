import { createEffectLogic } from "@xstate/effect";
import { Schema } from "effect";

import { PumpDesk } from "../desk.ts";

export const idleLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.idle(input.capped)),
  schemas: { input: Schema.Struct({ capped: Schema.Boolean }) },
});
