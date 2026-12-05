import { Predicate, Schema } from "effect";

import type { ClaimKey } from "#platform/claims/claim-key.ts";
import type { SessionId } from "#platform/host-id.ts";
import type { SealId } from "#seal/seal-id.ts";

const CLAIMS = Symbol.for("@rc312/opencode-directorate/claims@1");

const LAYOUT = 1;

const StoredLaunchHint = Schema.Struct({
  seal: Schema.String,
  session: Schema.String,
});

const newLaunches = () => new Map<string, typeof StoredLaunchHint.Type>();

const freshClaims = () => ({
  epochs: new Map<ClaimKey, string>(),
  fenced: new Set<string>(),
  holders: new Map<ClaimKey, string>(),
  launches: newLaunches(),
  layout: LAYOUT,
  parents: new Map<SessionId, SessionId>(),
  seals: new Map<SessionId, SealId>(),
});

export type ClaimsTable = ReturnType<typeof freshClaims>;

const isClaimsTable = (
  value: unknown
): value is Omit<ClaimsTable, "launches"> &
  Partial<Pick<ClaimsTable, "launches">> =>
  Predicate.hasProperty(value, "layout") && value.layout === LAYOUT;

export const claimsTable = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, CLAIMS)?.value;

  if (isClaimsTable(found)) {
    return Object.assign(found, { launches: found.launches ?? newLaunches() });
  }

  const table = freshClaims();
  Object.defineProperty(globalThis, CLAIMS, { value: table });

  return table;
};
