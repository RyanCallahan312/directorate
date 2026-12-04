import { readFileSync } from "node:fs";

import type { WireCase, WireFormat } from "./protocol.ts";

// Only these shipped values are historical inputs. Normalization goldens and unrelated fixtures can evolve.
export const historicalWireInputs = [
  "seal.json",
  "ledger.json",
  "directorate.json",
  "directorate.sparse.json",
  "directorate.empty-sections.json",
  "ship.json",
  "ship.waiting.json",
  "ship.paused.json",
  "ship.complete.json",
  "ship-attach.json",
  "binding-intent.json",
  "binding-intent.legacy.json",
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
  downgrade: {},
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
  readonly signedZero?: readonly string[];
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

const ship = JSON.parse(fixture("ship.json"));
const { awaiting: _awaiting, wokeAt: _wokeAt, ...shipWithoutEpochs } = ship;
const { inbox } = ship;
const { deliveredAt: _deliveredAt, ...undelivered } = inbox;

const shipRecheckEmpty = JSON.stringify({
  ...ship,
  step: "recheck:directorate-20260102000000-bbbbbb:",
});

const shipRecheckMultiline = JSON.stringify({
  ...ship,
  step: "recheck:directorate-20260102000000-bbbbbb:a\nb:c",
});

const shipAt = (token: string) =>
  JSON.stringify({
    ...ship,
    awaiting: { ses_child1: "WIRE_NUMBER", ses_child2: 13.5 },
    inbox: { ...inbox, deliveredAt: "WIRE_NUMBER" },
    startedAt: "WIRE_NUMBER",
    wokeAt: "WIRE_NUMBER",
  }).replaceAll('"WIRE_NUMBER"', token);

const handoverAt = (token: string) =>
  '{"inbox":[' +
  `{"inquired":false,"kind":"hook","label":"terminal","trigger":{"_tag":"Terminal","at":${token}}},` +
  `{"inquired":false,"kind":"hook","label":"settled","trigger":{"_tag":"Settled","at":${token},"delivered":true,"id":"msg_inb1"}},` +
  `{"inquired":false,"kind":"hook","label":"idle","trigger":{"_tag":"Idle","seen":{"ses_child1":${token},"ses_child2":13.5}}}` +
  '],"kinds":{}}';

const numeric = (
  format: WireFormat,
  build: (token: string) => string,
  signedZero: readonly string[]
): ExpectedCase[] => [
  ...epochs.map((token) => {
    const text = build(token);

    // JSON serialization does not persist the sign of zero; raw observations still check it.
    const expected = JSON.stringify(JSON.parse(text));

    const row = { expected, format, id: `${format} ${token}`, text };

    return token === "-0" ? { ...row, signedZero } : row;
  }),
  ...invalidEpochs.map((token) => ({
    format,
    id: `${format} invalid ${token}`,
    rejected: true as const,
    text: build(token),
  })),
];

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
  stored("ship", "ship.json"),
  stored("ship", "ship.waiting.json"),
  stored("ship", "ship.paused.json"),
  stored("ship", "ship.complete.json"),
  {
    expected: shipRecheckEmpty,
    format: "ship",
    id: "ship recheck empty fingerprint",
    text: shipRecheckEmpty,
  },
  {
    expected: shipRecheckMultiline,
    format: "ship",
    id: "ship recheck newline and colon in fingerprint",
    text: shipRecheckMultiline,
  },
  stored("attach", "ship-attach.json"),
  stored("binding", "binding-intent.json"),
  stored("binding", "binding-intent.legacy.json"),
  {
    expected: fixture("binding-intent.json"),
    format: "binding",
    id: "unknown input binding field is dropped",
    text: JSON.stringify({
      ...JSON.parse(fixture("binding-intent.json")),
      unexpected: true,
    }),
  },
  {
    expected: fixture("ship-attach.json"),
    format: "attach",
    id: "unknown input attach field is dropped",
    text: JSON.stringify({
      ...JSON.parse(fixture("ship-attach.json")),
      unexpected: true,
    }),
  },
  {
    format: "binding",
    id: "unsupported binding version",
    rejected: true,
    text: JSON.stringify({
      ...JSON.parse(fixture("binding-intent.json")),
      version: 2,
    }),
  },
  {
    expected: JSON.stringify({ ...shipWithoutEpochs, inbox: undelivered }),
    format: "ship",
    id: "optional epochs absent",
    text: JSON.stringify({ ...shipWithoutEpochs, inbox: undelivered }),
  },
  ...numeric("ship", shipAt, [
    "/awaiting/ses_child1",
    "/inbox/deliveredAt",
    "/startedAt",
    "/wokeAt",
  ]),
  ...numeric("handover", handoverAt, [
    "/inbox/0/trigger/at",
    "/inbox/1/trigger/at",
    "/inbox/2/trigger/seen/ses_child1",
  ]),
];
