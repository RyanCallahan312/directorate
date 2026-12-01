import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import { readProof } from "./read-proof.ts";

export const recovery = createEffectLogic({
  effect: ({ input }) =>
    readProof(input).pipe(Effect.map((value) => ({ input, value }))),
  schemas: {
    input: InvokeInputs.recovery,
    output: InvokeOutputs.recovery,
  },
});
