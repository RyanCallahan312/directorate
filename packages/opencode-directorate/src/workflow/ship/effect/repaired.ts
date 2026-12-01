import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { ShipDesk } from "../desk.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import { ShipStamp } from "./stamp.ts";

export const repaired = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* repairAttach() {
      const desk = yield* ShipDesk;
      const stamp = yield* ShipStamp;

      return yield* desk.answerOnFailure(
        input.job,
        stamp.stampOf(input.seal, input.ship)
      );
    }).pipe(Effect.map((value) => ({ input, value }))),
  schemas: { input: InvokeInputs.repaired, output: InvokeOutputs.repaired },
});
