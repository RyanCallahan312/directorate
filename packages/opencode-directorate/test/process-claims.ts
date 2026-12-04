import { Effect } from "effect";

import type { ActivationId } from "../src/platform/activation-id.ts";
import {
  ChangeBulletin,
  ClaimHolder,
  reviewClaim,
  SessionHints,
  WriterCarryover,
  WriterClaims,
  writerCapabilities,
} from "../src/platform/claims.ts";
import type { ClaimKey, YieldThunk } from "../src/platform/claims.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { runPromise } from "./memory-log.ts";

export { writerCapabilities } from "../src/platform/claims.ts";

export const authorityFixture = ({
  claim,
  requestHandover,
  ...authority
}: WriterClaims["Service"]) => ({
  ...authority,
  claim: (
    key: ClaimKey,
    holder: string,
    epoch: ActivationId,
    stepDown: YieldThunk
  ) => claim(key, ClaimHolder.make({ epoch, holder }), stepDown),
  yield: requestHandover,
});

export const processClaims = Effect.gen(function* processClaimFixture() {
  const writers = yield* WriterClaims;
  const hints = yield* SessionHints;
  const carryover = yield* WriterCarryover;
  const bulletin = yield* ChangeBulletin;

  return { ...authorityFixture(writers), ...hints, ...carryover, ...bulletin };
});

export type ProcessClaims = Effect.Success<typeof processClaims>;

export const useProcessClaims = <A, E, R>(
  use: (claims: ProcessClaims) => Effect.Effect<A, E, R>
) => processClaims.pipe(Effect.flatMap(use));

/** Observe ownership across whole-plugin activations. */
export const reviewHolder = (seal: string) =>
  runPromise(
    useProcessClaims((claims) =>
      claims.holderOf(reviewClaim(SealIdSchema.make(seal)))
    ).pipe(Effect.provide(writerCapabilities))
  );
