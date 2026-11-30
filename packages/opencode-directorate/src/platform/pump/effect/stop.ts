import { createEffectLogic } from "@xstate/effect";
import { Schema } from "effect";

import { PumpDesk } from "../desk.ts";
import { HolderSchema } from "../protocol.ts";

/** Closes the actor's Scope (joining any commit), then releases the claim: always on the holder's own timeline. */
export const stopLogic = createEffectLogic({
  effect: ({ input }) => PumpDesk.use((desk) => desk.stop(input.holder)),
  schemas: { input: HolderSchema, output: Schema.Void },
});
