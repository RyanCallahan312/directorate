import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { ShipDesk } from "../desk.ts";
import { ShipEvidence } from "../host-evidence.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";

export const checkpointed = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* checkCheckpoint() {
      const desk = yield* ShipDesk;
      const evidence = yield* ShipEvidence;

      const value = yield* desk.answerOnFailure(
        input.job,
        evidence.checkpoint(input.sessionID, input.plan)
      );

      return { input, value };
    }),
  schemas: {
    input: InvokeInputs.checkpointed,
    output: InvokeOutputs.checkpointed,
  },
});
