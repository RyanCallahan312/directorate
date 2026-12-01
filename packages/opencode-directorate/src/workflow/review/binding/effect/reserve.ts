import { createEffectLogic } from "@xstate/effect";
import { DateTime, Effect, Option } from "effect";

import { Host, hostLocationKey } from "../../../../platform/platform.ts";
import { sealId } from "../../lifecycle.ts";
import { asShipId } from "../../ship-link.ts";
import { BindingCancellationLatches } from "../cancellation-latches.ts";
import {
  BindingIntent,
  bindingIntents,
  Replacing,
  reservedLink,
  storedChange,
  storedLink,
  TakingOver,
} from "../intent.ts";
import { answering } from "../ports.ts";
import {
  ReserveInputSchema,
  ReservedBindingSchema,
  ValidatedBindingSchema,
} from "../protocol.ts";

export const reserveLogic = createEffectLogic({
  effect: ({ input }) =>
    answering(
      input.requestId,
      Effect.gen(function* reserve() {
        const {
          plan,
          start: { request },
        } = input;

        const resuming = ValidatedBindingSchema.isAnyOf(["ResumeBinding"]);
        const rechecking = ValidatedBindingSchema.isAnyOf(["RecheckBinding"]);

        const desk = yield* BindingCancellationLatches;
        yield* desk.checkCancelled(input.requestId);

        const proposed = resuming(plan)
          ? plan.resume
          : yield* sealId(yield* DateTime.now);

        const shipID = Option.getOrUndefined(asShipId(request.ship));

        if (plan.prior || resuming(plan)) {
          yield* (yield* bindingIntents).save(
            BindingIntent.make({
              kind: storedChange(
                resuming(plan) ? TakingOver.make({}) : Replacing.make({})
              ),
              link: storedLink(reservedLink(rechecking(plan), shipID)),
              location: hostLocationKey((yield* Host).location),
              priorOwner: plan.prior?.ownerSession,
              priorSeal: plan.prior?.id,
              proposed,
              scope: request.scope,
              session: input.session,
              ship: shipID,
              version: 1,
            })
          );

          yield* desk
            .checkCancelled(input.requestId)
            .pipe(
              Effect.tapError(() =>
                bindingIntents.pipe(
                  Effect.flatMap((pending) => pending.clear(input.session))
                )
              )
            );
        }

        return ReservedBindingSchema.make({ plan, proposed });
      })
    ),
  schemas: { input: ReserveInputSchema, output: ReservedBindingSchema },
});
