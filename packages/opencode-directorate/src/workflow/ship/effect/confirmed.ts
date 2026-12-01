import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { ShipDesk } from "../desk.ts";
import { admissionIn } from "../evidence.ts";
import { ShipEvidence } from "../host-evidence.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";

export const confirmed = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* confirmAdmission() {
      const desk = yield* ShipDesk;
      const evidence = yield* ShipEvidence;

      const value = yield* desk.answerOnFailure(
        input.job,
        evidence
          .records(input.sessionID)
          .pipe(Effect.map((messages) => admissionIn(messages, input.ship)))
      );

      return { input, value };
    }),
  schemas: { input: InvokeInputs.confirmed, output: InvokeOutputs.confirmed },
});
