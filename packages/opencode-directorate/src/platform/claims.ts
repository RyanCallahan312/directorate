import { Context, Effect, Layer, Option, Schema } from "effect";
import type { Scope } from "effect";

import { ActivationIdSchema } from "#platform/activation-id.ts";
import type { ActivationId } from "#platform/activation-id.ts";
import { ChangeBulletin } from "#platform/claims/change-bulletin.ts";
import type {
  ClaimFamilySchema,
  ClaimKey,
} from "#platform/claims/claim-key.ts";
import { claimsTable } from "#platform/claims/claims-table.ts";
import type { ClaimsTable } from "#platform/claims/claims-table.ts";
import { SessionHints } from "#platform/claims/session-hints.ts";
import { asSessionId } from "#platform/host-id.ts";
import type { SessionId } from "#platform/host-id.ts";
import type { ClaimContested } from "#platform/mailroom.ts";
import { asSealId } from "#seal/seal-id.ts";
import type { SealId } from "#seal/seal-id.ts";

export { ChangeBulletin } from "#platform/claims/change-bulletin.ts";

export {
  bindingClaim,
  ClaimFamilySchema,
  ClaimKeySchema,
  familyOf,
  reviewClaim,
} from "#platform/claims/claim-key.ts";

export type { ClaimKey } from "#platform/claims/claim-key.ts";

export { SessionHints } from "#platform/claims/session-hints.ts";

type ClaimFamily = typeof ClaimFamilySchema.Type;

interface ClaimIds {
  readonly binding: SessionId;
  readonly review: SealId;
}

type ClaimIdDecoders = {
  readonly [F in ClaimFamily]: (id: string) => Option.Option<ClaimIds[F]>;
};

const claimIdDecoders: ClaimIdDecoders = {
  binding: asSessionId,
  review: asSealId,
};

export class ClaimHolder extends Schema.Class<
  ClaimHolder,
  { readonly brand: unique symbol }
>("directorate/ClaimHolder")({
  epoch: ActivationIdSchema,
  holder: ActivationIdSchema,
}) {}

export class ClaimGranted extends Schema.TaggedClass<
  ClaimGranted,
  { readonly brand: unique symbol }
>()("Granted", {}) {}

class HeldBy extends Schema.TaggedClass<
  HeldBy,
  { readonly brand: unique symbol }
>()("HeldBy", { epoch: ActivationIdSchema, holder: ActivationIdSchema }) {}

class Fenced extends Schema.TaggedClass<
  Fenced,
  { readonly brand: unique symbol }
>()("Fenced", { epoch: ActivationIdSchema }) {}

export const ClaimResultSchema = Schema.Union([
  ClaimGranted,
  HeldBy,
  Fenced,
]).pipe(Schema.toTaggedUnion("_tag"));

const holderOfUnsafe = (table: ClaimsTable, key: ClaimKey) => {
  const holder = table.holders.get(key);

  return holder === undefined
    ? undefined
    : ClaimHolder.make({ epoch: holder, holder });
};

const claimedUnsafe = <F extends ClaimFamily>(
  table: ClaimsTable,
  family: F
) => {
  const prefix = `${family}:`;
  const decode = claimIdDecoders[family];

  return table.holders
    .keys()
    .filter((key) => key.startsWith(prefix))
    .map((key) => decode(key.slice(prefix.length)))
    .flatMap(Option.toArray)
    .toArray();
};

const releaseUnsafe = (
  table: ClaimsTable,
  key: ClaimKey,
  holder: ActivationId
) => {
  if (table.holders.get(key) !== holder) {
    return false;
  }

  table.holders.delete(key);

  return true;
};

const claim = (table: ClaimsTable, key: ClaimKey, holder: ActivationId) =>
  Effect.sync(() => {
    if (table.fenced.has(holder)) {
      return Fenced.make({ epoch: holder });
    }

    const current = table.holders.get(key);

    if (current !== undefined) {
      return HeldBy.make({ epoch: current, holder: current });
    }

    table.holders.set(key, holder);

    return ClaimGranted.make({});
  });

const releaseAll = (table: ClaimsTable, epoch: ActivationId) =>
  Effect.sync(() => {
    table.fenced.delete(epoch);

    return [...table.holders].flatMap(([key, holder]) =>
      holder === epoch && releaseUnsafe(table, key, holder) ? [key] : []
    );
  });

type Hold = (key: ClaimKey) => Effect.Effect<void, ClaimContested, Scope.Scope>;

const writerClaimsOf = (table: ClaimsTable, hold: Hold) => ({
  hold,
  claim: (key: ClaimKey, holder: ActivationId) => claim(table, key, holder),
  claimedSeals: Effect.sync(() => new Set(claimedUnsafe(table, "review"))),
  fence: (epoch: ActivationId) =>
    Effect.sync(() => {
      table.fenced.add(epoch);
    }),
  holderOf: (key: ClaimKey) => Effect.sync(() => holderOfUnsafe(table, key)),
  isFenced: (epoch: ActivationId) => Effect.sync(() => table.fenced.has(epoch)),
  release: (key: ClaimKey, holder: ActivationId) =>
    Effect.sync(() => releaseUnsafe(table, key, holder)),
  releaseAll: (epoch: ActivationId) => releaseAll(table, epoch),
});

export class WriterClaims extends Context.Service<
  WriterClaims,
  ReturnType<typeof writerClaimsOf>
>()("directorate/WriterClaims") {
  static readonly make = (hold: Hold) =>
    Effect.sync(() => writerClaimsOf(claimsTable(), hold));
  static readonly layerWith = (hold: Hold) =>
    Layer.effect(this, this.make(hold));
  static readonly layer = this.layerWith(() => Effect.void);
}

export const writerCapabilitiesWith = <R>(
  hold: Effect.Effect<Hold, never, R>
) =>
  Layer.mergeAll(
    Layer.unwrap(hold.pipe(Effect.map(WriterClaims.layerWith))),
    SessionHints.layer,
    ChangeBulletin.layer
  );

export const writerCapabilities = Layer.mergeAll(
  WriterClaims.layer,
  SessionHints.layer,
  ChangeBulletin.layer
);
