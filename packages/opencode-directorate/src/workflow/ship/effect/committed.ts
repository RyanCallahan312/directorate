import { createEffectLogic } from "@xstate/effect";
import { Effect, Exit, Option } from "effect";

import { ShipStatus } from "../command.ts";
import { ShipDesk } from "../desk.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import { ShipWriter } from "../storage.ts";

export const committed = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* commitShip() {
      const desk = yield* ShipDesk;
      const writer = yield* ShipWriter;

      return yield* writer.commit(input.sessionID, input.write).pipe(
        Effect.exit,
        Effect.flatMap((writeExit) =>
          Exit.isFailure(writeExit) || input.answer
            ? desk
                .finish(
                  input.job,
                  Exit.isSuccess(writeExit) && input.status !== undefined
                    ? Exit.fail(new ShipStatus({ message: input.status }))
                    : writeExit
                )
                .pipe(
                  Effect.as(
                    Exit.isSuccess(writeExit)
                      ? Option.some(writeExit.value)
                      : Option.none()
                  )
                )
            : Effect.succeedSome(writeExit.value)
        ),
        Effect.uninterruptible
      );
    }),
  schemas: { input: InvokeInputs.committed, output: InvokeOutputs.committed },
});
