import { createEffectLogic } from "@xstate/effect";
import { Schema } from "effect";

import { PumpDesk } from "../desk.ts";
import { HolderSchema } from "../protocol.ts";

export const stopLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.stop(input.holder)),
  schemas: { input: HolderSchema, output: Schema.Void },
});
