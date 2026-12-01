import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { ShipDesk } from "../desk.ts";
import { ShipEvidence } from "../host-evidence.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";

export const probed = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* probeSession() {
      const desk = yield* ShipDesk;
      const evidence = yield* ShipEvidence;

      const value = yield* desk.answerOnFailure(
        input.job,
        evidence.hostSession(input.sessionID)
      );

      return { input, value };
    }),
  schemas: { input: InvokeInputs.probed, output: InvokeOutputs.probed },
});
