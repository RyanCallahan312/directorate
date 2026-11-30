import { createEffectLogic } from "@xstate/effect";
import { Schema } from "effect";

import { PumpDesk } from "../desk.ts";
import { HolderSchema } from "../protocol.ts";

export const hydrateLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.hydrate(input.holder)),
  schemas: { input: HolderSchema, output: Schema.Boolean },
});
