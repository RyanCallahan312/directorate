import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { ShipDesk } from "../desk.ts";
import { ShipEvidence } from "../host-evidence.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";

export const replanned = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* replan() {
      const desk = yield* ShipDesk;
      const evidence = yield* ShipEvidence;

      const { plan } = input.base;

      return yield* desk.renderSettled(
        input.requestId,
        plan
          ? evidence.stillPlanned(input.sessionID, input.base, plan)
          : Effect.succeed(false)
      );
    }).pipe(Effect.map((value) => ({ input, value }))),
  schemas: { input: InvokeInputs.replanned, output: InvokeOutputs.replanned },
});
