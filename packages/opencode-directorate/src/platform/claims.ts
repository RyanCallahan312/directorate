import { Context, Effect, Layer, Option, Schema } from "effect";

import { ActivationIdSchema } from "#platform/activation-id.ts";
import type { ActivationId } from "#platform/activation-id.ts";
import {
  bulletinService,
  ChangeBulletin,
} from "#platform/claims/change-bulletin.ts";
import type {
  ClaimFamilySchema,
  ClaimKey,
} from "#platform/claims/claim-key.ts";
import { claimsTable } from "#platform/claims/claims-table.ts";
import type { ClaimsTable } from "#platform/claims/claims-table.ts";
import {
  SessionHints,
  sessionHintsOf,
} from "#platform/claims/session-hints.ts";
import { asSealId } from "#seal/seal-id.ts";

export { ChangeBulletin } from "#platform/claims/change-bulletin.ts";

export {
  bindingClaim,
  ClaimFamilySchema,
  claimKey,
  ClaimKeySchema,
  familyOf,
  reviewClaim,
} from "#platform/claims/claim-key.ts";

export type { ClaimKey } from "#platform/claims/claim-key.ts";

export { SessionHints } from "#platform/claims/session-hints.ts";

type ClaimFamily = typeof ClaimFamilySchema.Type;

export class ClaimHolder extends Schema.Class<
  ClaimHolder,
  { readonly brand: unique symbol }
>("directorate/ClaimHolder")({
  epoch: ActivationIdSchema,
  holder: Schema.String,
}) {}

export class ClaimGranted extends Schema.TaggedClass<
  ClaimGranted,
  { readonly brand: unique symbol }
>()("Granted", {}) {}

class HeldBy extends Schema.TaggedClass<
  HeldBy,
  { readonly brand: unique symbol }
>()("HeldBy", { epoch: ActivationIdSchema, holder: Schema.String }) {}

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
    : ClaimHolder.make({
        epoch: ActivationIdSchema.make(table.epochs.get(key) ?? ""),
        holder,
      });
};

const claimedUnsafe = (table: ClaimsTable, family: ClaimFamily) => {
  const prefix = `${family}:`;

  return [...table.holders.keys()].flatMap((key) =>
    key.startsWith(prefix) ? [key.slice(prefix.length)] : []
  );
};

const releaseUnsafe = (table: ClaimsTable, key: ClaimKey, holder: string) => {
  if (table.holders.get(key) !== holder) {
    return false;
  }

  table.holders.delete(key);
  table.epochs.delete(key);

  return true;
};

const claim = (table: ClaimsTable, key: ClaimKey, holder: ActivationId) =>
  Effect.sync(() => {
    if (table.fenced.has(holder)) {
      return Fenced.make({ epoch: holder });
    }

    const current = table.holders.get(key);

    if (current !== undefined) {
      return HeldBy.make({
        epoch: ActivationIdSchema.make(table.epochs.get(key) ?? ""),
        holder: current,
      });
    }

    table.holders.set(key, holder);
    table.epochs.set(key, holder);

    return ClaimGranted.make({});
  });

const releaseAll = (table: ClaimsTable, epoch: ActivationId) =>
  Effect.sync(() => {
    table.fenced.delete(epoch);

    return [...table.epochs].flatMap(([key, of]) => {
      const holder = table.holders.get(key);

      return of === epoch &&
        holder !== undefined &&
        releaseUnsafe(table, key, holder)
        ? [key]
        : [];
    });
  });

const writerClaimsOf = (table: ClaimsTable) => ({
  claim: (key: ClaimKey, holder: ActivationId) => claim(table, key, holder),
  claimedSeals: Effect.sync(
    () =>
      new Set(
        claimedUnsafe(table, "review").flatMap((id) =>
          Option.toArray(asSealId(id))
        )
      )
  ),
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
  static readonly layer = Layer.sync(WriterClaims, () =>
    writerClaimsOf(claimsTable())
  );
}

export const writerCapabilities = Layer.effectContext(
  Effect.sync(() => {
    const table = claimsTable();
    const writers = writerClaimsOf(table);
    const hints = sessionHintsOf(table);

    return Context.make(WriterClaims, writers).pipe(
      Context.add(SessionHints, hints),
      Context.add(ChangeBulletin, bulletinService)
    );
  })
);
