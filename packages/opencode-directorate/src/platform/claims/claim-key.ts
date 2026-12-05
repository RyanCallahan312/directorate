import { Schema } from "effect";

import type { SessionId } from "#platform/host-id.ts";
import type { SealId } from "#seal/seal-id.ts";

export const ClaimFamilySchema = Schema.Literals(["review", "binding"]);

type ClaimFamily = typeof ClaimFamilySchema.Type;

export const ClaimKeySchema = Schema.String.check(
  Schema.isPattern(/^(?:review|binding):.+$/u)
).pipe(Schema.brand("ClaimKey"));

export type ClaimKey = typeof ClaimKeySchema.Type;

export const claimKey = (family: ClaimFamily, id: string) =>
  ClaimKeySchema.make(`${family}:${id}`);

const decodeFamily = Schema.decodeUnknownOption(ClaimFamilySchema);

export const familyOf = (key: string) =>
  decodeFamily(key.slice(0, Math.max(0, key.indexOf(":"))));

export const reviewClaim = (seal: SealId) => claimKey("review", seal);

export const bindingClaim = (session: SessionId) =>
  claimKey("binding", session);
