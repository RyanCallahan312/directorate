import type { EffectActor } from "@xstate/effect";
import { Context, Deferred, Effect, Exit, Option } from "effect";

import { beforeHookDeadline, HOOK_DEADLINE } from "#platform/platform.ts";
import type { Mailroom, RequestId } from "#platform/platform.ts";
import type { reviewMachine } from "#review/machine/machine.ts";
import { awaitReviewStopped } from "#review/machine/selectors.ts";
import type { LineAnswerSchema } from "#review/protocol.ts";
import type { SealId } from "#seal/seal-id.ts";

export const settingsLineChannel = (mailroom: Mailroom["Service"]) =>
  Effect.gen(function* makeLineChannel() {
    const lines = yield* mailroom.channel<
      Option.Option<string | undefined>,
      never
    >(HOOK_DEADLINE);

    return {
      answer: ({ line, requestIds, served }: typeof LineAnswerSchema.Type) =>
        Effect.forEach(
          requestIds,
          (requestId) =>
            lines.reply(
              requestId,
              Exit.succeed(served ? Option.some(line) : Option.none())
            ),
          { concurrency: 1, discard: true }
        ),
      forget: lines.forget,
      open: lines.open,
    };
  });

export const reviewSettingsLine = (
  lines: Effect.Success<ReturnType<typeof settingsLineChannel>>,
  nextRequest: (kind: string) => RequestId,
  running: (
    id: SealId
  ) => Effect.Effect<EffectActor<typeof reviewMachine> | undefined>,
  requestLine: (id: SealId, requestId: RequestId) => Effect.Effect<boolean>
) => {
  const lineOf = (sealId: SealId, requestId: RequestId) =>
    Effect.gen(function* line() {
      const reply = yield* lines.open(requestId);
      const heard = yield* requestLine(sealId, requestId);
      const actor = yield* running(sealId);

      if (!heard || actor === undefined) {
        return Option.none<string | undefined>();
      }

      return yield* Effect.raceFirst(
        Deferred.await(reply).pipe(Effect.flatten),
        awaitReviewStopped(actor).pipe(
          Effect.as(Option.none<string | undefined>())
        )
      );
    });

  const settingsLine = (sealId: SealId) =>
    Effect.suspend(() => {
      const requestId = nextRequest("settings");

      return lineOf(sealId, requestId).pipe(
        beforeHookDeadline("the review's settings line"),
        Effect.orElseSucceed(() => Option.none<string | undefined>()),
        Effect.ensuring(lines.forget(requestId))
      );
    });

  return { settingsLine };
};

export class SettingsLine extends Context.Service<
  SettingsLine,
  ReturnType<typeof reviewSettingsLine>
>()("directorate/SettingsLine") {}
