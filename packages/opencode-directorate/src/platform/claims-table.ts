import { Predicate } from "effect";

import type { SealId } from "../seal/seal-id.ts";
import type { ClaimKey, YieldThunk } from "./claims.ts";
import type { SessionId } from "./host-id.ts";

const CLAIMS = Symbol.for("@rc312/opencode-directorate/claims@1");

const LAYOUT = 1;

const freshClaims = () => ({
  epochs: new Map<ClaimKey, string>(),
  fenced: new Set<string>(),
  holders: new Map<ClaimKey, string>(),
  layout: LAYOUT,
  parents: new Map<SessionId, SessionId>(),
  seals: new Map<SessionId, SealId>(),
  yielding: new Map<ClaimKey, Promise<void>>(),
  yields: new Map<ClaimKey, YieldThunk>(),
});

export type ClaimsTable = ReturnType<typeof freshClaims>;

const isClaimsTable = (value: unknown): value is ClaimsTable =>
  Predicate.hasProperty(value, "layout") && value.layout === LAYOUT;

export const claimsTable = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, CLAIMS)?.value;

  if (isClaimsTable(found)) {
    return found;
  }

  const table = freshClaims();
  Object.defineProperty(globalThis, CLAIMS, { value: table });

  return table;
};
