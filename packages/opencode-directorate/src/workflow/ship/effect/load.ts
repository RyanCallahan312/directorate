import { createEffectLogic } from "@xstate/effect";
import { Effect, Option, Result } from "effect";

import { currentEpochMillis } from "../../../platform/stored.ts";
import { assertAgent, isStatus } from "../command.ts";
import { ShipDesk } from "../desk.ts";
import { ShipEvidence } from "../host-evidence.ts";
import { isCommandTrigger, TriggerSchema } from "../job.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import { ShipStore } from "../storage.ts";

export const load = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* loadShip() {
      const desk = yield* ShipDesk;
      const evidence = yield* ShipEvidence;
      const store = yield* ShipStore;

      return yield* desk.answerOnFailure(
        input.job,
        Effect.gen(function* loading() {
          const loaded = yield* store.load(input.sessionID);
          const now = yield* currentEpochMillis;
          const { trigger } = input.job;

          const command = isCommandTrigger(trigger)
            ? trigger.command
            : undefined;

          const asks = command !== undefined && !isStatus(command);

          const session = asks
            ? yield* evidence.session(input.sessionID)
            : undefined;

          const attaching = TriggerSchema.isAnyOf(["Reconcile"])(trigger)
            ? Option.getOrUndefined(yield* store.intent(input.sessionID))
            : undefined;

          return {
            ...loaded,
            attaching,
            now,
            session: session && {
              elsewhere: session.elsewhere,
              fromAgent: Result.isFailure(
                yield* assertAgent(session.agent).pipe(Effect.result)
              ),
            },
          };
        })
      );
    }),
  schemas: { input: InvokeInputs.load, output: InvokeOutputs.load },
});
