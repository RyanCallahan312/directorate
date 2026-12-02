import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { Records, sealIdOf } from "../../../../records/records.ts";
import { SessionRouting } from "../../../../seal/seal.ts";
import { AbandonRefused } from "../../custody.ts";
import {
  recheckable as requireReportedRecheckSource,
  ReviewConflict,
} from "../../lifecycle.ts";
import { BindingCancellationLatches } from "../cancellation-latches.ts";
import { answering } from "../ports.ts";
import { StartInputSchema, ValidatedBindingSchema } from "../protocol.ts";

export const validateLogic = createEffectLogic({
  effect: ({ input }) =>
    answering(
      input.requestId,
      Effect.gen(function* validate() {
        const store = yield* Records;
        const routing = yield* SessionRouting;
        const { actor, request } = input.start;

        const earlier = request.recheck
          ? yield* store.load(yield* sealIdOf(request.recheck, "lookup"))
          : undefined;

        if (earlier) {
          yield* requireReportedRecheckSource(earlier);
        }

        const prior = yield* routing.active(actor.session);

        const replaced =
          prior && prior.id !== request.resume ? prior : undefined;

        if (replaced) {
          if (!request.abandon) {
            return yield* new ReviewConflict({
              message: `This session already holds an active containment seal ${replaced.id}. Close it with directorate_report, or pass abandon: true to file its partial directive and start over.`,
            });
          }

          if (replaced.ownerSession !== actor.session) {
            return yield* new AbandonRefused({ seal: replaced.id });
          }
        }

        yield* (yield* BindingCancellationLatches).checkCancelled(
          input.requestId
        );

        const { cases } = ValidatedBindingSchema;

        if (earlier) {
          return cases.RecheckBinding.make({ earlier, prior: replaced });
        }

        if (request.resume) {
          const resume = yield* sealIdOf(request.resume, "door");

          return cases.ResumeBinding.make({ prior: replaced, resume });
        }

        return cases.FreshBinding.make({ prior: replaced });
      })
    ),
  schemas: { input: StartInputSchema, output: ValidatedBindingSchema },
});
