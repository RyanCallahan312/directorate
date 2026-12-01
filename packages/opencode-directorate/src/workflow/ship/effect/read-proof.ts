import { Effect, Result } from "effect";

import { ShipDesk } from "../desk.ts";
import { proven } from "../evidence.ts";
import { Traced, Unproven, Untraced } from "../handoff.ts";
import { ShipEvidence } from "../host-evidence.ts";
import type { InvokeInputs } from "../protocol.ts";
import { ShipWriter } from "../storage.ts";

export const readProof = Effect.fnUntraced(function* readProof({
  failed,
  job,
  sessionID,
  ship,
  write,
}: typeof InvokeInputs.recovery.Type) {
  const desk = yield* ShipDesk;
  const evidence = yield* ShipEvidence;
  const writer = yield* ShipWriter;

  return yield* desk.answerOnFailure(
    job,
    Effect.gen(function* proving() {
      const written = write
        ? yield* writer.commit(sessionID, write).pipe(Effect.uninterruptible)
        : undefined;

      const proof = proven(
        written?.ship ?? ship,
        yield* evidence.records(sessionID),
        failed
      );

      if (!proof) {
        return { proof: Unproven.make({}), written };
      }

      return {
        proof: Result.isFailure(proof)
          ? Untraced.make({ reason: proof.failure })
          : Traced.make({
              origin: proof.success.origin,
              reason: proof.success.reason,
            }),
        written,
      };
    })
  );
});
