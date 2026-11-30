import { Context, Effect, Layer, Option, Schema } from "effect";

import { asSealId } from "../seal/seal-id.ts";
import type { SealId } from "../seal/seal-id.ts";
import { ActivationIdSchema } from "./activation-id.ts";
import type { ActivationId } from "./activation-id.ts";
import { bulletinService, ChangeBulletin } from "./change-bulletin.ts";
import { claimsTable } from "./claims-table.ts";
import type { ClaimsTable } from "./claims-table.ts";
import type { SessionId } from "./host-id.ts";
import { SessionHints, sessionHintsOf } from "./session-hints.ts";
import { WriterCarryover, writerCarryoverOf } from "./writer-carryover.ts";

export { ChangeBulletin } from "./change-bulletin.ts";

export { SessionHints } from "./session-hints.ts";

export { WriterCarryover } from "./writer-carryover.ts";

/** The aggregates a live writer is claimed for. */
export const ClaimFamilySchema = Schema.Literals(["review", "ship", "binding"]);

export type ClaimFamily = typeof ClaimFamilySchema.Type;

/** `<family>:<id>`: the one aggregate a claim covers. Built only by `claimKey` and the per-family constructors. */
export const ClaimKeySchema = Schema.String.check(
  Schema.isPattern(/^(?:review|ship|binding):.+$/u)
).pipe(Schema.brand("ClaimKey"));

export type ClaimKey = typeof ClaimKeySchema.Type;

/** The claim key of `family`'s aggregate `id`. */
export const claimKey = (family: ClaimFamily, id: string) =>
  ClaimKeySchema.make(`${family}:${id}`);

const decodeFamily = Schema.decodeUnknownOption(ClaimFamilySchema);

/** The family a claim key (or any `<family>:<id>` text) names, if it names one. */
export const familyOf = (key: string) =>
  decodeFamily(key.slice(0, Math.max(0, key.indexOf(":"))));

/** A review's claim: `review:<sealId>`. */
export const reviewClaim = (seal: SealId) => claimKey("review", seal);

/** A ship's claim: `ship:<sessionId>`. */
export const shipClaim = (session: SessionId) => claimKey("ship", session);

/** A session binding's claim: `binding:<sessionId>`. */
export const bindingClaim = (session: SessionId) =>
  claimKey("binding", session);

export type YieldThunk = () => Promise<void>;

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

export class HeldBy extends Schema.TaggedClass<
  HeldBy,
  { readonly brand: unique symbol }
>()("HeldBy", { epoch: ActivationIdSchema, holder: Schema.String }) {}

export class Fenced extends Schema.TaggedClass<
  Fenced,
  { readonly brand: unique symbol }
>()("Fenced", { epoch: ActivationIdSchema }) {}

export const ClaimResultSchema = Schema.Union([
  ClaimGranted,
  HeldBy,
  Fenced,
]).pipe(Schema.toTaggedUnion("_tag"));

export type ClaimResult = typeof ClaimResultSchema.Type;

export const isClaimGranted = ClaimResultSchema.isAnyOf(["Granted"]);

const handOver = async (thunk: YieldThunk | undefined, settled: () => void) => {
  try {
    await thunk?.();
  } catch {
    // The holder did not step down cleanly: its claim stays, and so does the asker's wait for it to go.
    settled();

    return;
  }

  settled();
};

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
  table.yields.delete(key);
  table.yielding.delete(key);

  return true;
};

const claim = (
  table: ClaimsTable,
  key: ClaimKey,
  writer: ClaimHolder,
  yieldFn: YieldThunk
) =>
  Effect.sync(() => {
    const { epoch, holder } = writer;

    if (table.fenced.has(epoch)) {
      return Fenced.make({ epoch });
    }

    const current = table.holders.get(key);

    if (current !== undefined && current !== holder) {
      return HeldBy.make({
        epoch: ActivationIdSchema.make(table.epochs.get(key) ?? ""),
        holder: current,
      });
    }

    table.holders.set(key, holder);
    table.epochs.set(key, epoch);
    table.yields.set(key, yieldFn);

    return ClaimGranted.make({});
  });

const requestHandover = (table: ClaimsTable, key: ClaimKey) =>
  Effect.suspend(() => {
    if (!table.holders.has(key)) {
      return Effect.void;
    }

    const pending = table.yielding.get(key);

    if (pending !== undefined) {
      return Effect.promise(() => pending);
    }

    const handover = handOver(table.yields.get(key), () => {
      if (table.yielding.get(key) === handover) {
        table.yielding.delete(key);
      }
    });

    table.yielding.set(key, handover);

    return Effect.promise(() => handover);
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
  claim: (key: ClaimKey, writer: ClaimHolder, yieldFn: YieldThunk) =>
    claim(table, key, writer, yieldFn),
  claimed: (family: ClaimFamily) =>
    Effect.sync(() => claimedUnsafe(table, family)),
  /** The seals whose review has a live writer now, which retention leaves alone. */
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
  /** Whether the activation `epoch` is fenced: it claims nothing new, and its Mailroom takes no new command. */
  isFenced: (epoch: ActivationId) => Effect.sync(() => table.fenced.has(epoch)),
  release: (key: ClaimKey, holder: string) =>
    Effect.sync(() => releaseUnsafe(table, key, holder)),
  releaseAll: (epoch: ActivationId) => releaseAll(table, epoch),
  requestHandover: (key: ClaimKey) => requestHandover(table, key),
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
    const carryover = writerCarryoverOf();

    return Context.make(WriterClaims, writers).pipe(
      Context.add(SessionHints, hints),
      Context.add(WriterCarryover, carryover),
      Context.add(ChangeBulletin, bulletinService)
    );
  })
);
