import { readFileSync } from "node:fs";

import { Schema } from "effect";

import type { WireCase, WireFormat } from "./protocol.ts";

// Only these shipped values are historical inputs. Normalization goldens and unrelated fixtures can evolve.
export const historicalWireInputs = [
  "seal.json",
  "ledger.json",
  "directorate.json",
  "directorate.sparse.json",
  "directorate.empty-sections.json",
] as const;

export const fixture = (name: string) =>
  readFileSync(new URL(`../stored/${name}`, import.meta.url), "utf-8");

export const epochs = [
  "0",
  "-0",
  "1.25",
  "-1.25",
  "5e-324",
  "-5e-324",
  "8640000000000000",
  "-8640000000000000",
  "8640000000000001",
  "-8640000000000001",
  "9007199254740992",
  "-9007199254740992",
  "1.7976931348623157e308",
  "-1.7976931348623157e308",
];

export const invalidEpochs = ["null", '"1"', "true", "1e309", "-1e309"];

export type WireDirection = "upgrade" | "downgrade";

type CanonicalOutput = "writer" | "reader";

/** Optional fields newer than the pinned release, which its reader drops when it rewrites a candidate seal. */
const unreleasedRegionFields = ["inherited"];
const unreleasedRootFields = Array.of<string>();

const JsonObject = Schema.Record(Schema.String, Schema.Json);

const decodeStoredSeal = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({ regions: Schema.Array(JsonObject) }),
      [JsonObject]
    )
  )
);

const omitting = (value: typeof JsonObject.Type, keys: readonly string[]) =>
  Object.fromEntries(
    Object.entries(value).filter(([key]) => !keys.includes(key))
  );

const asReleasedSeal = (text: string) => {
  const { regions, ...seal } = decodeStoredSeal(text);

  return JSON.stringify({
    ...omitting(seal, unreleasedRootFields),
    regions: regions.map((region) => omitting(region, unreleasedRegionFields)),
  });
};

/** Format-wide changes also apply to generated handoffs and journal recovery. */
const canonicalOutput: Record<
  WireDirection,
  Partial<
    Record<
      WireFormat,
      Partial<Record<CanonicalOutput, (text: string) => string>>
    >
  >
> = {
  downgrade: { seal: { reader: asReleasedSeal } },
  upgrade: {},
};

export const expectedOutput = (
  direction: WireDirection,
  format: WireFormat,
  stage: CanonicalOutput,
  text: string
) => canonicalOutput[direction][format]?.[stage]?.(text) ?? text;

interface WriterExpectation {
  readonly expected?: string;
  readonly rejected?: true;
}

export interface ExpectedCase extends WireCase, WriterExpectation {
  /** Only declare an override when a direction differs from the shared wire contract. */
  readonly directions?: Partial<
    Record<
      WireDirection,
      {
        /** Expected JSON after the receiving reader rewrites the writer's stored value. */
        readonly reader?: string;
        readonly writer?: WriterExpectation;
      }
    >
  >;
}

const stored = (
  format: WireFormat,
  name: (typeof historicalWireInputs)[number],
  golden: string = name
): ExpectedCase => ({
  expected: fixture(golden),
  format,
  id: name,
  text: fixture(name),
});

export const wireCases: readonly ExpectedCase[] = [
  stored("seal", "seal.json"),
  stored("ledger", "ledger.json"),
  stored("settings", "directorate.json"),
  stored(
    "settings",
    "directorate.sparse.json",
    "directorate.sparse.expected.json"
  ),
  stored(
    "settings",
    "directorate.empty-sections.json",
    "directorate.empty-sections.expected.json"
  ),
  {
    format: "settings",
    id: "all settings unset",
    text: '{"budget_minutes":{},"lenses":{},"panel":{}}',
  },
  {
    format: "settings",
    id: "unknown setting",
    rejected: true,
    text: '{"panel":{"enabeld":true}}',
  },
];
