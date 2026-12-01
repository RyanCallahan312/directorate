import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { ShipDesk } from "../desk.ts";
import { admissionIn } from "../evidence.ts";
import { ShipEvidence } from "../host-evidence.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";

export const inquired = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* inquire() {
      const desk = yield* ShipDesk;
      const evidence = yield* ShipEvidence;

      const seen = evidence.records(input.sessionID).pipe(
        Effect.map((messages) => admissionIn(messages, input.ship).seen),
        Effect.tapError((failure) =>
          Effect.logWarning(
            "[directorate] could not check the ship's queued input",
            failure
          )
        ),
        Effect.orElseSucceed(() => false)
      );

      const value = yield* desk.answerOnFailure(input.job, seen);

      return { input, value };
    }),
  schemas: {
    input: InvokeInputs.inquired,
    output: InvokeOutputs.inquired,
  },
});
