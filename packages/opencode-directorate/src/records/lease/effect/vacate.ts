import { createEffectLogic } from "@xstate/effect";

import { LeaseFile } from "../file.ts";
import { LeaseInputSchema, VacateOutputSchema } from "../protocol.ts";

export const vacateLogic = createEffectLogic({
  effect: ({ input }) =>
    LeaseFile.use((file) => file.vacate(input.root, input.token)),
  schemas: { input: LeaseInputSchema, output: VacateOutputSchema },
});
