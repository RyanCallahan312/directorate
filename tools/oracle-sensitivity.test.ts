import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  ciScripts,
  filingReplayScript,
  generateCorpus,
  sensitivityCount,
} from "../packages/opencode-directorate/test/blackbox/corpus.ts";
import { hashScript } from "../packages/opencode-directorate/test/blackbox/script.ts";
import { sensitivityReport } from "./oracle-sensitivity.ts";

const corpusHash = (hashes: readonly string[]) =>
  createHash("sha256").update(hashes.join("\n")).digest("hex");

const base = "fixture-base";
const seed = 123;
const count = sensitivityCount;
const corpus = corpusHash(generateCorpus(seed, count).map(hashScript));
const filingHash = hashScript(filingReplayScript);
const predecessor = ciScripts.find((script) => script !== filingReplayScript);

assert.ok(predecessor);

const isolated = {
  corpusHash: corpusHash([filingHash]),
  count: 1,
  op: "isolated",
  pids: [6, 7],
  predecessorHash: hashScript(predecessor),
};

const clean = {
  corpusHash: corpus,
  count,
  guardsBaseline: "passed",
  op: "sensitivity-baseline",
  pids: [8, 9],
  seed,
};

const guard = '`test/fixture.test.ts`: "rejects the fixture mutant"';
const guards = new Map([["T1", guard]]);

const survivor = {
  control: "T1",
  corpusHash: corpus,
  count,
  guard: {
    guards: [
      { file: "test/fixture.test.ts", title: "rejects the fixture mutant" },
    ],
    row: `| T1 | fixture rule | fixture mutation | ${guard} | **caught** | fixture assertion |  |`,
  },
  op: "survived",
  pids: [10, 11],
  restored: true,
};

const raw = (phase: string, id: string) => ({
  at: "2026-01-01T00:00:00.000Z",
  id,
  phase,
  seal: "directorate-20260101000000-c0c0c0",
});

const fixedId = "msg_b76daa800001pbHBJnQZD8kspC";

const rawEvidence = {
  base: [
    raw("attempt", fixedId),
    raw("admitted", fixedId),
    raw("attempt", fixedId),
  ],
  candidate: [
    raw("attempt", "first-id"),
    raw("admitted", "first-id"),
    raw("attempt", "second-id"),
    raw("admitted", "second-id"),
  ],
};

const filing = {
  control: "fresh-on-replay",
  corpusHash: corpusHash([filingHash]),
  count: 1,
  difference: {
    reason:
      "candidate: filing replay requires two raw attempts with the same ID and one admission",
  },
  filing: rawEvidence,
  op: "killed",
  pids: [12, 13],
  request: {
    op: "run",
    script: filingReplayScript,
    scriptHash: filingHash,
    seq: 0,
  },
  restored: true,
};

const complete = {
  elapsedMs: 10,
  invalid: 0,
  killed: 0,
  op: "sensitivity-complete",
  survived: 1,
};

const render = (...rows: readonly object[]) =>
  sensitivityReport(
    rows.map((row) => JSON.stringify({ base, ...row })).join("\n"),
    base,
    guards
  );

const report = (...rows: readonly object[]) => render(isolated, clean, ...rows);

test("reports a survivor's actual corpus and named guard without counting the extra filing kill", () => {
  const rendered = report(survivor, filing, complete);

  assert.match(
    rendered,
    /killed \*\*0\/1\*\* original controls; \*\*1\*\* survived/u
  );
  assert.ok(
    rendered.includes(
      `T1 | 123 | ${count} | **survived** | No transcript difference`
    )
  );
  assert.match(
    rendered,
    /test\/fixture\.test\.ts.*First failure: fixture assertion/u
  );
  assert.match(
    rendered,
    /fresh-on-replay \| Fixed script \| 1 \| \*\*killed\*\*/u
  );
  assert.match(
    rendered,
    /base ID `msg_b76daa800001pbHBJnQZD8kspC` attempted twice and admitted once; mutant IDs `first-id` and `second-id` each attempted and admitted/u
  );
});

test("rejects unproven isolation, guard baseline, process separation, or restoration", () => {
  assert.throws(
    () =>
      render(
        { ...isolated, corpusHash: undefined },
        clean,
        survivor,
        filing,
        complete
      ),
    /Wrong filing replay isolation corpus/u
  );
  assert.throws(
    () =>
      render(
        { ...isolated, predecessorHash: filingHash },
        clean,
        survivor,
        filing,
        complete
      ),
    /Wrong filing replay isolation predecessor/u
  );
  assert.throws(
    () =>
      render(
        { ...isolated, pids: undefined },
        clean,
        survivor,
        filing,
        complete
      ),
    /Missing independent process evidence for filing replay isolation/u
  );
  assert.throws(
    () =>
      render(isolated, { ...clean, pids: [8, 8] }, survivor, filing, complete),
    /Missing independent process evidence for sensitivity baseline/u
  );
  assert.throws(
    () =>
      render(
        isolated,
        { ...clean, guardsBaseline: undefined },
        survivor,
        filing,
        complete
      ),
    /Missing passing original guard baseline/u
  );
  assert.throws(
    () =>
      render(
        isolated,
        { ...clean, difference: filing.difference },
        survivor,
        filing,
        complete
      ),
    /Unexpected difference in sensitivity baseline/u
  );
  assert.throws(
    () => report({ ...survivor, restored: undefined }, filing, complete),
    /Missing verified restoration for T1/u
  );
  assert.throws(
    () => report(survivor, { ...filing, restored: false }, complete),
    /Missing verified restoration for fresh-on-replay/u
  );
});

test("requires the fixed raw filing sequence and never counts base-side errors as kills", () => {
  assert.throws(
    () => report(survivor, { ...filing, filing: undefined }, complete),
    /Missing raw filing replay evidence/u
  );
  assert.throws(
    () =>
      report(
        survivor,
        {
          ...filing,
          filing: {
            ...rawEvidence,
            candidate: rawEvidence.candidate.slice(0, 3),
          },
        },
        complete
      ),
    /Incomplete raw candidate filing sequence/u
  );
  assert.throws(
    () =>
      report(
        survivor,
        {
          ...filing,
          filing: {
            ...rawEvidence,
            base: [
              raw("attempt", fixedId),
              raw("admitted", fixedId),
              raw("attempt", "other-id"),
            ],
          },
        },
        complete
      ),
    /Base filing attempts and admission did not use the fixed raw ID/u
  );
  assert.throws(
    () =>
      report(
        survivor,
        {
          ...filing,
          filing: {
            ...rawEvidence,
            candidate: [
              ...rawEvidence.candidate.slice(0, 3),
              raw("admitted", "first-id"),
            ],
          },
        },
        complete
      ),
    /Candidate filing attempts did not use distinct raw IDs with matching admissions/u
  );
  assert.throws(
    () =>
      report(
        survivor,
        {
          ...filing,
          filing: {
            ...rawEvidence,
            candidate: [
              { ...raw("attempt", "first-id"), at: "2026-01-01T00:00:01.000Z" },
              ...rawEvidence.candidate.slice(1),
            ],
          },
        },
        complete
      ),
    /Invalid raw candidate filing observation/u
  );
  assert.throws(
    () =>
      report(
        {
          ...survivor,
          difference: { reason: "base: violated commit before answer" },
          op: "killed",
          request: filing.request,
        },
        filing,
        complete
      ),
    /Base-side error is not a kill for T1/u
  );
  assert.throws(
    () =>
      report(
        survivor,
        {
          ...filing,
          difference: {
            reason:
              "candidate: unrelated filing replay requires two raw attempts",
          },
        },
        complete
      ),
    /Wrong filing replay verdict/u
  );
});

test("rejects missing, invalid, duplicate, unknown, or incomplete trial evidence", () => {
  assert.throws(() => report(filing, complete), /Missing trial T1/u);
  assert.throws(
    () =>
      report(
        { ...survivor, detail: "timeout", op: "invalid" },
        filing,
        complete
      ),
    /Invalid trial T1: timeout/u
  );
  assert.throws(
    () => report(survivor, survivor, filing, complete),
    /Duplicate trial T1/u
  );
  assert.throws(
    () => report({ ...survivor, control: "T2" }, filing, complete),
    /Unknown trial T2/u
  );
  assert.throws(
    () => report({ ...survivor, count: count - 1 }, filing, complete),
    /Incomplete trial T1/u
  );
  assert.throws(
    () => report({ ...survivor, guard: undefined }, filing, complete),
    /Missing named guard for T1/u
  );
  assert.throws(
    () => report(survivor, { ...filing, request: undefined }, complete),
    /Missing divergence evidence/u
  );
  assert.throws(
    () => report(survivor, filing, { ...complete, survived: 0 }),
    /Wrong survived total/u
  );
});
