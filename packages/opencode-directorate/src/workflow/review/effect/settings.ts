import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { describe } from "../../../feature/settings/file.ts";
import { SettingsStore } from "../../../feature/settings/settings.ts";
import { SealInputSchema, SettingsOutputSchema } from "../protocol.ts";

export const settingsLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* settings() {
      if (!input.seal) {
        return { frozen: false, line: undefined };
      }

      const store = yield* SettingsStore;

      return yield* store.load(input.seal.repo).pipe(
        Effect.map((loaded) => ({
          frozen: true,
          line: describe(loaded.effective) || undefined,
        })),
        Effect.catch((error) =>
          Effect.succeed({
            frozen: false,
            line: `unreadable: ${error.message}`,
          })
        )
      );
    }),
  schemas: { input: SealInputSchema, output: SettingsOutputSchema },
});
