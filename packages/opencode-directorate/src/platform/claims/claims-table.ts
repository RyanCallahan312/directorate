import { Schema } from "effect";

import type { ActivationId } from "#platform/activation-id.ts";
import type { ClaimKey } from "#platform/claims/claim-key.ts";
import { SessionIdSchema } from "#platform/host-id.ts";
import type { CallId, SessionId } from "#platform/host-id.ts";
import { SealIdSchema } from "#seal/seal-id.ts";
import type { SealId } from "#seal/seal-id.ts";

export class LaunchHint extends Schema.Class<
  LaunchHint,
  { readonly brand: unique symbol }
>("directorate/LaunchHint")({
  seal: SealIdSchema,
  session: SessionIdSchema,
}) {}

const freshClaims = () => ({
  fenced: new Set<ActivationId>(),
  holders: new Map<ClaimKey, ActivationId>(),
  launches: new Map<CallId, LaunchHint>(),
  parents: new Map<SessionId, SessionId>(),
  seals: new Map<SessionId, SealId>(),
});

export type ClaimsTable = ReturnType<typeof freshClaims>;

const claims = freshClaims();

export const claimsTable = () => claims;
