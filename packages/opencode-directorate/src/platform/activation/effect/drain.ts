import { createEffectLogic } from "@xstate/effect";

import { ActivationDesk } from "../desk.ts";
import { DrainOutput } from "../protocol.ts";

export const drainLogic = createEffectLogic({
  effect: ActivationDesk.use((desk) => desk.drain),
  schemas: { output: DrainOutput },
});
