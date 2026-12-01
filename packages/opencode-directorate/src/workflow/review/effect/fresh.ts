import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { currentEpochMillis } from "../../../platform/stored.ts";
import { Records, sameVersion } from "../../../records/records.ts";
import { FreshInputSchema, FreshOutputSchema } from "../protocol.ts";

export const freshLogic = createEffectLogic({
  effect: ({ input }) => {
    const held = input.version;

    const changed =
      held === undefined
        ? Effect.succeed(false)
        : Records.use((store) => store.version(input.id)).pipe(
            Effect.map((version) => !sameVersion(version, held)),
            Effect.orElseSucceed(() => false)
          );

    return Effect.all({ at: currentEpochMillis, changed });
  },
  schemas: { input: FreshInputSchema, output: FreshOutputSchema },
});
