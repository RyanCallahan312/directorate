import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import { readProof } from "./read-proof.ts";

export const attribution = createEffectLogic({
  effect: ({ input }) =>
    readProof(input).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: InvokeInputs.attribution,
    output: InvokeOutputs.attribution,
  },
});
