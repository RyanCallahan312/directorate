import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { PumpDesk } from "../desk.ts";
import { AnswerResultSchema, IdSchema } from "../protocol.ts";

export const answerLogic = createEffectLogic({
  effect: ({ input }) =>
    PumpDesk.use((desk) => desk.answer(input.id)).pipe(
      Effect.map((answered) => ({ answered, id: input.id }))
    ),
  schemas: { input: IdSchema, output: AnswerResultSchema },
});
