import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  filingReplayScript,
  generateCorpus,
} from "../packages/opencode-directorate/test/blackbox/corpus.ts";
import { hashScript } from "../packages/opencode-directorate/test/blackbox/script.ts";
import { sensitivityReport } from "./oracle-sensitivity.ts";

const corpusHash = (hashes: readonly string[]) =>
  createHash("sha256").update(hashes.join("\n")).digest("hex");

const base = "fixture-base";
const seed = 123;
const count = 16;
const corpus = corpusHash(generateCorpus(seed, count).map(hashScript));
const isolated = { count: 1, op: "isolated" };

const clean = {
  corpusHash: corpus,
  count,
  op: "sensitivity-baseline",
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
};

const filingHash = hashScript(filingReplayScript);

const filing = {
  control: "fresh-on-replay",
  corpusHash: corpusHash([filingHash]),
  count: 1,
  difference: { reason: "filing replay requires two raw attempts" },
  op: "killed",
  pids: [12, 13],
  request: {
    op: "run",
    script: filingReplayScript,
    scriptHash: filingHash,
    seq: 0,
  },
};

const complete = {
  elapsedMs: 10,
  invalid: 0,
  killed: 0,
  op: "sensitivity-complete",
  survived: 1,
};

const report = (...rows: readonly object[]) =>
  sensitivityReport(
    [isolated, clean, ...rows]
      .map((row) => JSON.stringify({ base, ...row }))
      .join("\n"),
    base,
    guards
  );

test("reports a survivor's actual corpus and named guard without counting the extra filing kill", () => {
  const rendered = report(survivor, filing, complete);

  assert.match(
    rendered,
    /killed \*\*0\/1\*\* original controls; \*\*1\*\* survived/u
  );
  assert.match(
    rendered,
    /T1 \| 123 \| 16 \| \*\*survived\*\* \| No transcript difference/u
  );
  assert.match(
    rendered,
    /test\/fixture\.test\.ts.*First failure: fixture assertion/u
  );
  assert.match(
    rendered,
    /fresh-on-replay \| Fixed script \| 1 \| \*\*killed\*\*/u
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
    () => report({ ...survivor, count: 15 }, filing, complete),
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
