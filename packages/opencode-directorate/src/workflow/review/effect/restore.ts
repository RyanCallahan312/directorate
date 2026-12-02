import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { Records } from "../../../records/records.ts";
import { commitResult } from "../door.ts";
import { IdInputSchema, TransactedSchema } from "../protocol.ts";

export const restoreLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* restore() {
      const store = yield* Records;

      return yield* commitResult(input.id, "unchanged", {
        seal: yield* store.load(input.id),
        version: undefined,
      });
    }),
  schemas: { input: IdInputSchema, output: TransactedSchema },
});
