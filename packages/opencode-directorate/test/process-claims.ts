import path from "node:path";

import { Schema, Effect } from "effect";

import {
  ChangeBulletin,
  reviewClaim,
  SessionHints,
  WriterClaims,
  writerCapabilities,
} from "../src/platform/claims.ts";
import type { ClaimKey } from "../src/platform/claims.ts";
import { LEASE_FILE } from "../src/records/lease/file.ts";
import { HeldElsewhere } from "../src/records/lease/protocol.ts";
import type { LeaseOutcomeSchema } from "../src/records/lease/protocol.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { runPromise } from "./memory-log.ts";

export { writerCapabilities } from "../src/platform/claims.ts";

export const processClaims = Effect.gen(function* processClaimFixture() {
  const writers = yield* WriterClaims;
  const hints = yield* SessionHints;
  const bulletin = yield* ChangeBulletin;

  return { ...writers, ...hints, ...bulletin };
}).pipe(Effect.withSpan("Directorate.processClaims"));

export type ProcessClaims = Effect.Success<typeof processClaims>;

export const useProcessClaims = <A, E, R>(
  use: (claims: ProcessClaims) => Effect.Effect<A, E, R>
) => processClaims.pipe(Effect.flatMap(use));

export const reviewClaimKey = (seal: string) =>
  reviewClaim(SealIdSchema.make(seal));

const holderOf = async (key: ClaimKey) =>
  await runPromise(
    useProcessClaims((claims) => claims.holderOf(key)).pipe(
      Effect.provide(writerCapabilities)
    )
  );

/** Observe ownership across whole-plugin activations. */
export const reviewHolder = async (seal: string) =>
  await holderOf(reviewClaimKey(seal));

export const leaseFileAt = (root: string) => path.join(root, LEASE_FILE);

export const isLeaseHeldElsewhere = (outcome: typeof LeaseOutcomeSchema.Type) =>
  Schema.is(HeldElsewhere)(outcome);
