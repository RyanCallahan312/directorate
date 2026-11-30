import { Schema } from "effect";

import type { Owner } from "../../../tools/refactor/ownership-rules.ts";
import { sizeGates } from "../../../tools/refactor/size.ts";

const gateSchema = Schema.Literals([
  "G1",
  "G2",
  "G3",
  "G4",
  "G5",
  "G6",
  "G7",
  "G8",
  ...sizeGates,
]);

export const gates = gateSchema.literals;

export type Gate = typeof gateSchema.Type;

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const ownerCounts = {
  "W1-a": count,
  "W1-b": count,
  "W1-c": count,
  "W1-d": count,
  "W1-e": count,
  "W1-f": count,
  "W1-g": count,
  "W2-a": count,
  "W2-b": count,
  "W2-c": count,
  "W2-d": count,
  "W2-e": count,
  "W3-a": count,
  "W3-b": count,
  orchestrator: count,
} satisfies Record<Owner, typeof count>;

export const owners = Object.keys(ownerCounts).filter((owner): owner is Owner =>
  Object.hasOwn(ownerCounts, owner)
);

const budgetSchema = Schema.Record(gateSchema, Schema.Struct(ownerCounts));

export type Budget = typeof budgetSchema.Type;

const decodeBudgetJSON = Schema.decodeUnknownSync(
  Schema.fromJsonString(budgetSchema)
);

export const decodeBudgetObject = Schema.decodeUnknownSync(budgetSchema);

export const parseBudget = (json: string) =>
  decodeBudgetJSON(json, { onExcessProperty: "error" });

const positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const sourcePath = /^src\/(?:[\w.-]+\/)*[\w.-]+\.(?:[cm]?ts|tsx)$/u;

const findingSchema = Schema.Struct({
  column: positive,
  file: Schema.String.check(Schema.isPattern(sourcePath)),
  gate: gateSchema,
  line: positive,
  message: Schema.NonEmptyString,
});

const providerSchema = Schema.Struct({
  gates: Schema.NonEmptyArray(gateSchema),
  observations: Schema.Array(findingSchema),
});

export const decodeProviders = Schema.decodeUnknownSync(
  Schema.Array(providerSchema)
);

export type Observation = typeof findingSchema.Type;

export type GuardObservations = typeof providerSchema.Type;
