import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { ShipDesk } from "../desk.ts";
import { ShipEvidence } from "../host-evidence.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";

export const classified = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* classifyInput() {
      const desk = yield* ShipDesk;
      const evidence = yield* ShipEvidence;

      const value = yield* desk.answerOnFailure(
        input.job,
        evidence.classify(input.sessionID, input.id)
      );

      return { input, value };
    }),
  schemas: { input: InvokeInputs.classified, output: InvokeOutputs.classified },
});
