import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { ShipDesk } from "../desk.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import { ShipWriter } from "../storage.ts";

export const dropped = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* dropShip() {
      const desk = yield* ShipDesk;
      const writer = yield* ShipWriter;

      return yield* writer.drop(input.sessionID).pipe(
        Effect.exit,
        Effect.flatMap((exit) => desk.finish(input.job, exit)),
        Effect.uninterruptible
      );
    }),
  schemas: { input: InvokeInputs.dropped, output: InvokeOutputs.dropped },
});
