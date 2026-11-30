import { createEffectLogic } from "@xstate/effect";
import { Effect, Option, Result } from "effect";

import { currentEpochMillis } from "../../../platform/stored.ts";
import { assertAgent, isStatus } from "../command.ts";
import { isCommandTrigger, ShipDesk, TriggerSchema } from "../logic.ts";
import { JobInputSchema, LoadOutputSchema } from "../protocol.ts";

/**
 * The ship as stored now, for the job about to run, and the time it is read at. A command reads its session too, and a
 * reconciliation any attach a stop left unfinished.
 */
export const load = createEffectLogic({
  effect: ({ input }) =>
    ShipDesk.use((desk) =>
      desk.settled(
        input.job,
        Effect.gen(function* loading() {
          const loaded = yield* desk.load(input.sessionID);
          const now = yield* currentEpochMillis;
          const { trigger } = input.job;

          const command = isCommandTrigger(trigger)
            ? trigger.command
            : undefined;

          // Status reads nothing more.
          const asks = command !== undefined && !isStatus(command);

          const session = asks
            ? yield* desk.session(input.sessionID)
            : undefined;

          const attaching = TriggerSchema.isAnyOf(["Reconcile"])(trigger)
            ? Option.getOrUndefined(yield* desk.intent(input.sessionID))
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
      )
    ),
  schemas: { input: JobInputSchema, output: LoadOutputSchema },
});
