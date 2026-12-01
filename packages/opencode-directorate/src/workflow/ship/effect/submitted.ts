import { createEffectLogic } from "@xstate/effect";
import { Cause, Effect, Exit, Option } from "effect";

import type { SessionId } from "../../../platform/host-id.ts";
import { causeMessage } from "../command.ts";
import { ShipDesk } from "../desk.ts";
import { refusedWith, unsentWith } from "../handoff.ts";
import { ShipPrompt, uncertainAdmission } from "../prompt.ts";
import { InvokeInputs, InvokeOutputs } from "../protocol.ts";
import type { ShipState } from "../state.ts";
import { ShipWriter } from "../storage.ts";

const trackSuccessfulWrites = (
  writer: ShipWriter["Service"],
  sessionID: SessionId
) => {
  let last: Effect.Success<ReturnType<typeof writer.commit>> | undefined;

  const persist = (ship: ShipState) =>
    writer.commit(sessionID, ship).pipe(
      Effect.tap((written) =>
        Effect.sync(() => {
          last = written;
        })
      )
    );

  return { latest: () => Option.fromNullishOr(last), persist };
};

export const submitted = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* submitInput() {
      const desk = yield* ShipDesk;
      const admission = yield* ShipPrompt;
      const writer = yield* ShipWriter;

      const { id, intent, job, manual, sessionID, text } = input;
      const { submitted: admitted } = input;
      const writes = trackSuccessfulWrites(writer, sessionID);

      const leave = (ship: ShipState) =>
        writes
          .persist(ship)
          .pipe(
            Effect.catchCause((failure) =>
              Effect.logWarning(
                `[directorate] could not persist ship pause after prompt failure: ${Cause.pretty(failure)}`
              )
            )
          );

      const send = manual
        ? admission
            .prompt(sessionID, admitted, id, text, job.requestId)
            .pipe(Effect.asVoid)
        : admission.marker(sessionID, admitted, id).pipe(Effect.asVoid);

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* submitting() {
          const intended = yield* Effect.exit(writes.persist(intent));

          if (Exit.isFailure(intended)) {
            yield* leave(unsentWith(admitted, causeMessage(intended.cause)));

            return intended;
          }

          const sent = yield* Effect.exit(
            manual ? restore(send) : admission.capped(send)
          );

          if (Exit.isFailure(sent)) {
            yield* leave(
              refusedWith(
                admitted,
                causeMessage(sent.cause),
                uncertainAdmission(sent.cause)
              )
            );

            return sent;
          }

          return yield* Effect.exit(
            writes.persist(admitted).pipe(Effect.onError(() => leave(admitted)))
          );
        }).pipe(
          Effect.flatMap((exit) => desk.finish(job, exit)),
          Effect.map(writes.latest)
        )
      );
    }),
  schemas: { input: InvokeInputs.submitted, output: InvokeOutputs.submitted },
});
