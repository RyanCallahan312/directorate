import { createEffectLogic } from "@xstate/effect";

import { LeaseFile } from "../file.ts";
import { BeatOutputSchema, LeaseInputSchema } from "../protocol.ts";

export const beatLogic = createEffectLogic({
  effect: ({ input }) =>
    LeaseFile.use((file) => file.beat(input.root, input.token)),
  schemas: { input: LeaseInputSchema, output: BeatOutputSchema },
});
