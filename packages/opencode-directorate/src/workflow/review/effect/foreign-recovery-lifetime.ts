import { createEffectLogic } from "@xstate/effect";

import { RecoveryProducer } from "../foreign-recovery.ts";
import {
  ForeignRecoveryLifetimeValueSchema,
  ReviewRecoveryTurnSchema,
} from "../protocol.ts";

export const foreignRecoveryLifetime = createEffectLogic({
  effect: ({ input }) =>
    RecoveryProducer.use((producer) => producer.own(input)),
  schemas: {
    input: ReviewRecoveryTurnSchema,
    output: ForeignRecoveryLifetimeValueSchema,
  },
});
