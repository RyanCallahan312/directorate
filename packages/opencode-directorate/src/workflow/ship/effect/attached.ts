import { createEffectLogic } from "@xstate/effect";
import { Cause, Effect, Option } from "effect";

import { causeMessage } from "../command.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import { ShipWriter } from "../storage.ts";
import { ShipStamp } from "./stamp.ts";

export const attachSealLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* attached() {
      const writer = yield* ShipWriter;
      const stamp = yield* ShipStamp;

      return yield* writer.recordAttachIntent(input.sessionID, input.seal).pipe(
        Effect.andThen(stamp.stamped(input.seal, input.write.id)),
        Effect.map((named) =>
          named === input.write.id
            ? Option.none<string>()
            : Option.some("it names another ship.")
        ),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => Effect.succeedSome(causeMessage(cause))
        )
      );
    }).pipe(
      Effect.map((failure) => ({
        failure: Option.getOrUndefined(failure),
        input,
      }))
    ),
  schemas: { input: InvokeInputs.attached, output: InvokeOutputs.attached },
});
