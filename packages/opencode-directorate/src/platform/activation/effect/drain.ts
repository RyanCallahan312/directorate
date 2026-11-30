import { createEffectLogic } from "@xstate/effect";

import { ActivationDesk } from "../desk.ts";

/** Every Pump of the activation stops (its command in flight finishing first) and releases its claim. */
export const drainLogic = createEffectLogic({
  effect: ActivationDesk.use((desk) => desk.drain),
});
