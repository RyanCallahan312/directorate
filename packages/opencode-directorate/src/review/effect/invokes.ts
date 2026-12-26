import { createEffectLogic } from "@xstate/effect";
import { Effect, Option, Schema } from "effect";

import { Records } from "#records/records.ts";
import { ReviewJobs, commitResult } from "#review/door.ts";
import { fileRequest } from "#review/effect/file.ts";
import { epilogue } from "#review/epilogue.ts";
import {
  ClosingInputSchema,
  ClosingTurnSchema,
  IdInputSchema,
  RequestInputSchema,
  SealInputSchema,
  SettingsOutputSchema,
  TransactedSchema,
} from "#review/protocol.ts";
import { describe, describeProfile } from "#settings/file.ts";
import { SettingsStore } from "#settings/settings.ts";

const transactRequest = Effect.fnUntraced(function* transactRequest(
  input: typeof RequestInputSchema.Type
) {
  const jobs = yield* ReviewJobs;
  const job = yield* jobs.take(input.requestId);

  return yield* Option.getOrElse(job, () => commitResult());
});

export const transactLogic = createEffectLogic({
  effect: ({ input }) => transactRequest(input),
  schemas: { input: RequestInputSchema, output: TransactedSchema },
});

const restoreRecord = (input: typeof IdInputSchema.Type) =>
  Records.use((store) => store.open(input.id)).pipe(
    Effect.flatMap(commitResult)
  );

export const restoreLogic = createEffectLogic({
  effect: ({ input }) => restoreRecord(input),
  schemas: { input: IdInputSchema, output: TransactedSchema },
});

export const settingsLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* settings() {
      if (!input.seal) {
        return { frozen: false, line: undefined };
      }

      if (input.seal.profile) {
        return { frozen: true, line: describeProfile(input.seal.profile) };
      }

      const store = yield* SettingsStore;

      return yield* store.load(input.seal.repo).pipe(
        Effect.map((loaded) => ({
          frozen: true,
          line: Option.getOrUndefined(
            Option.filter(
              Option.fromNullishOr(describe(loaded.effective)),
              (value) => value !== ""
            )
          ),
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

export const finishLogic = createEffectLogic({
  effect: ({ input }) =>
    ClosingTurnSchema.match(input.turn, {
      Epilogue: () => epilogue(input.seal).pipe(Effect.as(undefined)),
      File: fileRequest,
      Restore: restoreRecord,
      Transact: transactRequest,
    }),
  schemas: {
    input: ClosingInputSchema,
    output: Schema.UndefinedOr(TransactedSchema),
  },
});
