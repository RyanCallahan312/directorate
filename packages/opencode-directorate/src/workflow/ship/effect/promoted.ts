import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { isSynthetic } from "../../../platform/platform.ts";
import { ShipDesk } from "../desk.ts";
import { checkpointHidesPlan, superseded } from "../evidence.ts";
import { ShipEvidence } from "../host-evidence.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import { isShipRunning } from "../state.ts";
import { ShipStore } from "../storage.ts";

export const promoted = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* readPromotion() {
      const desk = yield* ShipDesk;
      const evidence = yield* ShipEvidence;
      const store = yield* ShipStore;

      return yield* desk.renderSettled(
        input.requestId,
        Effect.gen(function* promoting() {
          const { owned, ship } = yield* store.load(input.sessionID);
          const plan = ship?.plan;

          if (
            !owned ||
            !ship ||
            !isShipRunning(ship) ||
            !plan ||
            ship.inbox?.id !== plan.id
          ) {
            return;
          }

          const stored = yield* evidence.history(input.sessionID);

          return {
            base: ship,
            hidden: checkpointHidesPlan(stored, plan),
            promoted: stored.some(
              (message) => message.id === plan.id && isSynthetic(message)
            ),
            superseded: superseded(stored, ship.id, plan.origin, plan.id),
          };
        })
      );
    }).pipe(Effect.map((value) => ({ input, value }))),
  schemas: { input: InvokeInputs.promoted, output: InvokeOutputs.promoted },
});
