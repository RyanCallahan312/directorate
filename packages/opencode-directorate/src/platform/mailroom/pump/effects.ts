import { createEffectLogic } from "@xstate/effect";
import { Effect, Schema } from "effect";

import { PumpDesk } from "#platform/mailroom/pump/desk.ts";
import {
  AnswerResultSchema,
  AttemptSchema,
  FreshResultSchema,
  IdSchema,
  IdleInputSchema,
  OfferResultSchema,
} from "#platform/mailroom/pump/protocol.ts";

const answer = createEffectLogic({
  effect: ({ input }) =>
    PumpDesk.use((desk) => desk.answer(input.id)).pipe(
      Effect.map((answered) => ({ answered, id: input.id }))
    ),
  schemas: { input: IdSchema, output: AnswerResultSchema },
});

const attempt = createEffectLogic({
  effect: PumpDesk.use((desk) => desk.attempt),
  schemas: { output: AttemptSchema },
});

const fresh = createEffectLogic({
  effect: ({ input }) =>
    PumpDesk.use((desk) => desk.fresh(input.id)).pipe(
      Effect.map((outcome) => ({ id: input.id, outcome }))
    ),
  schemas: { input: IdSchema, output: FreshResultSchema },
});

const hydrate = createEffectLogic({
  effect: PumpDesk.use((desk) => desk.hydrate),
  schemas: { output: Schema.Boolean },
});

const idle = createEffectLogic({
  effect: ({ input }) =>
    PumpDesk.use((desk) => desk.idle(input.capped)).pipe(
      Effect.as({ id: input.id })
    ),
  schemas: { input: IdleInputSchema, output: IdSchema },
});

const offer = createEffectLogic({
  effect: ({ input }) =>
    PumpDesk.use((desk) => desk.offer(input.id)).pipe(
      Effect.map((outcome) => ({ id: input.id, outcome }))
    ),
  schemas: { input: IdSchema, output: OfferResultSchema },
});

const stop = createEffectLogic({
  effect: PumpDesk.use((desk) => desk.stop),
  schemas: { output: Schema.Void },
});

export const pumpEffects = {
  answer,
  attempt,
  fresh,
  hydrate,
  idle,
  offer,
  stop,
};
