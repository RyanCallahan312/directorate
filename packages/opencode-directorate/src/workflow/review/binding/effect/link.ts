import { createEffectLogic } from "@xstate/effect";
import { Effect, Option } from "effect";

import type { Seal } from "../../../../seal/record.ts";
import {
  bindingIntents,
  liveNotice,
  NoShipNotice,
  recoveredNotice,
  ShipNoticeSchema,
} from "../intent.ts";
import type { ShipNotice } from "../intent.ts";
import type { Sealed } from "../ports.ts";
import { NotifySealedShip } from "../ports.ts";
import {
  CommittedBindingSchema,
  OpenedBindingSchema,
  ValidatedBindingSchema,
  CommittedInputSchema,
  NoOutputSchema,
} from "../protocol.ts";

const notifyShip = (notice: ShipNotice, seal: Seal, sealed: Sealed) =>
  ShipNoticeSchema.match(notice, {
    KickoffNotice: ({ scope, ship }) => sealed(seal, ship, scope),
    NoShipNotice: () => Effect.void,
    RecheckNotice: () => sealed(seal),
  });

const isRecheck = ValidatedBindingSchema.isAnyOf(["RecheckBinding"]);
const isResumed = OpenedBindingSchema.isAnyOf(["ResumedBinding"]);

export const linkLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* link() {
      const sealed = yield* NotifySealedShip;
      yield* CommittedBindingSchema.match(input.commit, {
        LiveCommit: ({ opened, plan, start }) =>
          notifyShip(
            liveNotice({
              recheck: isRecheck(plan),
              resumed: isResumed(opened),
              scope: start.request.scope,
              ship: start.request.ship,
            }),
            opened.seal,
            sealed
          ),
        RecoveredCommit: ({ seal }) =>
          Effect.gen(function* recoveredLink() {
            const intent = yield* (yield* bindingIntents).load(input.session);

            const notice = Option.match(intent, {
              onNone: () => NoShipNotice.make({}),
              onSome: recoveredNotice,
            });

            yield* notifyShip(notice, seal, sealed);
          }),
      });
    }),
  schemas: { input: CommittedInputSchema, output: NoOutputSchema },
});
