import { createEffectLogic } from "@xstate/effect";

import { LeaseFile } from "../file.ts";
import { LeaseInputSchema, PlaceOutputSchema } from "../protocol.ts";

export const placeLogic = createEffectLogic({
  effect: ({ input }) =>
    LeaseFile.use((file) => file.place(input.root, input.token)),
  schemas: { input: LeaseInputSchema, output: PlaceOutputSchema },
});
