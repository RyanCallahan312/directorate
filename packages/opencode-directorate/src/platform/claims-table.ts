import { Predicate } from "effect";

import type { SealId } from "../seal/seal-id.ts";
import type { ClaimKey, YieldThunk } from "./claims.ts";
import type { SessionId } from "./host-id.ts";

const CLAIMS = Symbol.for("@rc312/opencode-directorate/claims@1");

/** The table's layout version, beside the `@1` in its symbol: a copy reads only a table it understands. */
const LAYOUT = 1;

const freshClaims = () => ({
  /** Claim key → the epoch of its holder's activation. */
  epochs: new Map<ClaimKey, string>(),
  /** Epochs whose activations are closing: they claim nothing new. */
  fenced: new Set<string>(),
  /** Claim key → its holder's token. */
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

/** The process's table, installed by the first copy that asks: fixed on `globalThis`, never replaced. */
export const claimsTable = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, CLAIMS)?.value;

  if (isClaimsTable(found)) {
    return found;
  }

  const table = freshClaims();
  Object.defineProperty(globalThis, CLAIMS, { value: table });

  return table;
};
