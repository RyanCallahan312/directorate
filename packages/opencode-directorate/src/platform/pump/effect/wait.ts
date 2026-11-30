import { createEffectLogic } from "@xstate/effect";
import { Schema } from "effect";

import { PumpDesk } from "../desk.ts";
import { HolderSchema } from "../protocol.ts";

export const waitLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.wait(input.holder)),
  schemas: { input: HolderSchema, output: Schema.Void },
});
