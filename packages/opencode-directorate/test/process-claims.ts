import path from "node:path";

import { Effect } from "effect";

import type { ActivationId } from "../src/platform/activation-id.ts";
import {
  ChangeBulletin,
  ClaimHolder,
  reviewClaim,
  SessionHints,
  shipClaim,
  WriterCarryover,
  WriterClaims,
  writerCapabilities,
} from "../src/platform/claims.ts";
import type { ClaimKey, YieldThunk } from "../src/platform/claims.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { LEASE_FILE } from "../src/records/lease/file.ts";
import { HeldElsewhere } from "../src/records/lease/protocol.ts";
import type { LeaseOutcomeSchema } from "../src/records/lease/protocol.ts";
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

export const reviewClaimKey = (seal: string) =>
  reviewClaim(SealIdSchema.make(seal));

const holderOf = (key: ClaimKey) =>
  runPromise(
    useProcessClaims((claims) => claims.holderOf(key)).pipe(
      Effect.provide(writerCapabilities)
    )
  );

/** Observe ownership across whole-plugin activations. */
export const reviewHolder = (seal: string) => holderOf(reviewClaimKey(seal));

export const shipHolder = (session: string) =>
  holderOf(shipClaim(SessionIdSchema.make(session)));

export const yieldShipWriter = (session: string) =>
  runPromise(
    useProcessClaims((claims) =>
      claims.yield(shipClaim(SessionIdSchema.make(session)))
    ).pipe(Effect.provide(writerCapabilities))
  );

export const leaseFileAt = (root: string) => path.join(root, LEASE_FILE);

export const isLeaseHeldElsewhere = (outcome: typeof LeaseOutcomeSchema.Type) =>
  outcome instanceof HeldElsewhere;
