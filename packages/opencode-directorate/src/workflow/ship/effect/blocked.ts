import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { ShipDesk } from "../desk.ts";
import { ShipEvidence } from "../host-evidence.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";

export const blocked = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* readBlocker() {
      const desk = yield* ShipDesk;
      const evidence = yield* ShipEvidence;

      const value = yield* desk.answerOnFailure(
        input.job,
        Effect.gen(function* blocking() {
          const messages = yield* evidence.records(input.sessionID);

          const after = messages.slice(
            messages.findIndex((message) => message.id === input.origin) + 1
          );

          return yield* evidence.blocker(input.ship, after);
        })
      );

      return { input, value };
    }),
  schemas: { input: InvokeInputs.blocked, output: InvokeOutputs.blocked },
});
