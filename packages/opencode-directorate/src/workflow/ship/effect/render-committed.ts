import { createEffectLogic } from "@xstate/effect";
import { Effect, Exit, Option } from "effect";

import { ShipDesk, ShipReplies } from "../desk.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import { ShipWriter } from "../storage.ts";

export const renderCommitted = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* commitRender() {
      const desk = yield* ShipDesk;
      const { renders } = yield* ShipReplies;
      const writer = yield* ShipWriter;

      return yield* desk
        .renderSettled(
          input.requestId,
          writer.commitRender(input.sessionID, input.base, input.render)
        )
        .pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeedNone,
              onSome: ({ applied: storedPlanRendered, committed: written }) =>
                renders
                  .reply(
                    input.requestId,
                    Exit.succeed(
                      storedPlanRendered &&
                        input.text !== undefined &&
                        input.base.plan
                        ? Option.some({
                            id: input.base.plan.id,
                            text: input.text,
                          })
                        : Option.none()
                    )
                  )
                  .pipe(Effect.as(Option.fromNullishOr(written))),
            })
          ),
          Effect.uninterruptible
        );
    }),
  schemas: {
    input: InvokeInputs.renderCommitted,
    output: InvokeOutputs.renderCommitted,
  },
});
