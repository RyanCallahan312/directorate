import { readFileSync } from "node:fs";

import type { WireCase, WireFormat } from "./protocol.ts";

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

export interface ExpectedCase extends WireCase {
  readonly expected?: string;
  readonly signedZero?: readonly string[];
  readonly rejected?: true;
}

const shipBytes = (text: string) => {
  const { step, ...fields } = JSON.parse(text);

  return JSON.stringify({ ...fields, step });
};

const canonical = (
  format: WireFormat,
  name: string,
  golden = name
): ExpectedCase => {
  const bytes = fixture(golden);
  let expected = bytes;

  if (format === "ship") {
    expected = shipBytes(bytes);
  } else if (format === "attach") {
    expected = JSON.stringify(JSON.parse(bytes));
  }

  return { expected, format, id: name, text: fixture(name) };
};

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

    const expected =
      format === "ship" ? shipBytes(text) : JSON.stringify(JSON.parse(text));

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
  canonical("seal", "seal.json"),
  canonical("ledger", "ledger.json"),
  canonical("settings", "directorate.json"),
  canonical(
    "settings",
    "directorate.sparse.json",
    "directorate.sparse.expected.json"
  ),
  canonical(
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
  canonical("ship", "ship.json"),
  canonical("ship", "ship.waiting.json"),
  canonical("ship", "ship.paused.json"),
  canonical("ship", "ship.complete.json"),
  {
    expected: shipBytes(shipRecheckEmpty),
    format: "ship",
    id: "ship recheck empty fingerprint",
    text: shipRecheckEmpty,
  },
  {
    expected: shipBytes(shipRecheckMultiline),
    format: "ship",
    id: "ship recheck newline and colon in fingerprint",
    text: shipRecheckMultiline,
  },
  canonical("attach", "ship-attach.json"),
  canonical("binding", "binding-intent.json"),
  canonical("binding", "binding-intent.legacy.json"),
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
    expected: JSON.stringify(JSON.parse(fixture("ship-attach.json"))),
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
    expected: shipBytes(
      JSON.stringify({ ...shipWithoutEpochs, inbox: undelivered })
    ),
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
