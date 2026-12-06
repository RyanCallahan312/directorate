import { Effect, Schema } from "effect";

import { asSealId, SealIdSchema } from "#seal/seal-id.ts";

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

export class RecordChanged extends Schema.TaggedError<
  RecordChanged,
  { readonly brand: unique symbol }
>()("RecordChanged", {
  attempts: Schema.Finite,
  id: SealIdSchema,
}) {
  override get message() {
    return `Seal ${this.id} changed concurrently on all ${this.attempts} read attempts; retry.`;
  }
}

const SealUseSchema = Schema.Literals(["door", "lookup"]);

const UNKNOWN_SEAL_HINTS = Schema.Record(SealUseSchema, Schema.String).make({
  door: "Call directorate_seal first.",
  lookup:
    "Call directorate_seal first, or directorate_ledger_list with no seal to list recent seals.",
});

export const sealIdOf = (id: string, use: typeof SealUseSchema.Type) =>
  Effect.fromOption(asSealId(id)).pipe(
    Effect.mapError(
      () => new SealNotFound({ hint: UNKNOWN_SEAL_HINTS[use], id })
    )
  );

export const damagedAs =
  (id: string, damaged: string) =>
  <A>(self: Effect.Effect<A, Schema.SchemaError>) =>
    self.pipe(
      Effect.mapError(
        (e) => new RecordDamaged({ detail: e.message, id, what: damaged })
      )
    );
