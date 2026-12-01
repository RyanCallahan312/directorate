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
        Effect.flatMap((exit) =>
          Exit.isFailure(exit) || input.answer
            ? desk
                .finish(
                  input.job,
                  Exit.isSuccess(exit) && input.status !== undefined
                    ? Exit.fail(new ShipStatus({ message: input.status }))
                    : exit
                )
                .pipe(
                  Effect.as(
                    Exit.isSuccess(exit)
                      ? Option.some(exit.value)
                      : Option.none()
                  )
                )
            : Effect.succeedSome(exit.value)
        ),
        Effect.uninterruptible
      );
    }),
  schemas: { input: InvokeInputs.committed, output: InvokeOutputs.committed },
});
