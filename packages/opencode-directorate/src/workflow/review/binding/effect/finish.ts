import { createEffectLogic } from "@xstate/effect";
import { Effect, Exit, Option } from "effect";

import { ignore } from "../../../../platform/error.ts";
import { Host, hostLocationKey } from "../../../../platform/platform.ts";
import { withBudgetFooter } from "../../../../seal/seal.ts";
import {
  BindingIntent,
  bindingIntents,
  NoShipLink,
  pendingChange,
  RepairingMarker,
  storedChange,
  storedLink,
} from "../intent.ts";
import { answerStart } from "../ports.ts";
import {
  CommittedBindingSchema,
  FinishInputSchema,
  NoOutputSchema,
} from "../protocol.ts";

export const finishLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* finish() {
      const pending = yield* bindingIntents;

      const { requestId, seal, text } = CommittedBindingSchema.match(
        input.commit,
        {
          LiveCommit: ({ opened, requestId: caller }) => ({
            requestId: caller,
            seal: opened.seal,
            text: opened.text,
          }),
          RecoveredCommit: ({ seal: recovered }) => ({
            requestId: undefined,
            seal: recovered,
            text: "",
          }),
        }
      );

      if (input.marked) {
        yield* pending.clear(input.session);
      } else {
        const kept = Option.getOrUndefined(yield* pending.load(input.session));

        yield* pending
          .save(
            BindingIntent.make({
              ...kept,
              kind: storedChange(
                kept ? pendingChange(kept) : RepairingMarker.make({})
              ),
              link: storedLink(NoShipLink.make({})),
              location:
                kept?.location ?? hostLocationKey((yield* Host).location),
              proposed: seal.id,
              session: input.session,
              version: 1,
            })
          )
          .pipe(
            ignore(
              `could not keep the marker repair of ${input.session}`,
              "Warn"
            )
          );
      }

      const { content } = yield* withBudgetFooter(seal, text);
      yield* answerStart(requestId, Exit.succeed(content));
    }),
  schemas: { input: FinishInputSchema, output: NoOutputSchema },
});
