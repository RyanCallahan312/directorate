import { createEffectLogic } from "@xstate/effect";
import { Effect, Exit, Option } from "effect";

import { ShipDesk } from "../desk.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import { ShipWriter } from "../storage.ts";
import { ReviewUnlinked } from "./stamp.ts";

export const linked = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* linkReview() {
      const desk = yield* ShipDesk;
      const writer = yield* ShipWriter;

      return yield* writer.link(input.sessionID, input.write).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          desk
            .finish(
              input.job,
              Exit.isSuccess(exit) && input.failure !== undefined
                ? Exit.fail(new ReviewUnlinked({ message: input.failure }))
                : exit
            )
            .pipe(
              Effect.as(
                Exit.isSuccess(exit) ? exit.value : Option.none<never>()
              )
            )
        ),
        Effect.uninterruptible
      );
    }),
  schemas: { input: InvokeInputs.linked, output: InvokeOutputs.linked },
});
