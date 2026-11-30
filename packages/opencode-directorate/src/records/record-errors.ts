import { Effect, Schema } from "effect";

import { asSealId } from "../seal/seal-id.ts";

/**
 * No seal by that id: a malformed id (with a `hint` saying what to do instead), or one with no record under the state
 * `root` searched.
 */
export class SealNotFound extends Schema.TaggedError<
  SealNotFound,
  { readonly brand: unique symbol }
>()("SealNotFound", {
  hint: Schema.optional(Schema.String),
  id: Schema.String,
  root: Schema.optional(Schema.String),
}) {
  override get message() {
    return this.root === undefined
      ? `Unknown seal id "${this.id}". ${this.hint ?? ""}`
      : `Seal ${this.id} not found under ${this.root}.`;
  }
}

/**
 * A review record that exists, or must, cannot be read: unreadable, missing, or failing its schema. `what` says which
 * record and how; `detail` is the underlying failure, if any.
 */
export class RecordDamaged extends Schema.TaggedError<
  RecordDamaged,
  { readonly brand: unique symbol }
>()("RecordDamaged", {
  detail: Schema.optional(Schema.String),
  id: Schema.String,
  what: Schema.String,
}) {
  override get message() {
    return this.detail === undefined
      ? this.what
      : `${this.what}: ${this.detail}`;
  }
}

/** What a caller hands a seal id to: the door, which changes the review, or a lookup, which only reads the seal. */
const SealUseSchema = Schema.Literals(["door", "lookup"]);

/** What to do instead, for a malformed seal id handed to each. */
const UNKNOWN_SEAL_HINTS = Schema.Record(SealUseSchema, Schema.String).make({
  door: "Call directorate_seal first.",
  lookup:
    "Call directorate_seal first, or directorate_ledger_list with no seal to list recent seals.",
});

/**
 * A seal id from outside (a tool's input, a re-check request): the one place a string becomes a SealId. A malformed id
 * is not found, with the hint for its `use`.
 */
export const sealIdOf = (id: string, use: typeof SealUseSchema.Type) =>
  Effect.fromOption(asSealId(id)).pipe(
    Effect.mapError(
      () => new SealNotFound({ hint: UNKNOWN_SEAL_HINTS[use], id })
    )
  );

/** A record of review `id` that fails its schema is damage; `damaged` says which. */
export const damagedAs =
  (id: string, damaged: string) =>
  <A>(self: Effect.Effect<A, Schema.SchemaError>) =>
    self.pipe(
      Effect.mapError(
        (e) => new RecordDamaged({ detail: e.message, id, what: damaged })
      )
    );
