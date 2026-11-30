import { createEffectLogic } from "@xstate/effect";
import { Schema } from "effect";

import { PumpDesk } from "../desk.ts";

export const flushLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.flush(input.flush)),
  schemas: {
    input: Schema.Struct({ flush: Schema.Boolean }),
    output: Schema.Void,
  },
});
