import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { Schema } from "effect";

import {
  filingReplayScript,
  generateCorpus,
} from "../packages/opencode-directorate/test/blackbox/corpus.ts";
import {
  decodeRunRequest,
  hashScript,
} from "../packages/opencode-directorate/test/blackbox/script.ts";
import { gitText, resolveSemBase } from "./refactor/pinned.ts";

const originalResults =
  "packages/opencode-directorate/test/controls/RESULTS.md";

const filingControl = "fresh-on-replay";

const corpusCount = 16;

const Text = Schema.String.check(Schema.isMinLength(1));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Nonnegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const corpus = { corpusHash: Hash, count: Positive };

const record = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.JsonObject)
);

const isolation = Schema.decodeUnknownSync(
  Schema.Struct({ count: Schema.Literal(1), op: Schema.Literal("isolated") })
);

const baseline = Schema.decodeUnknownSync(
  Schema.Struct({
    ...corpus,
    op: Schema.Literal("sensitivity-baseline"),
    seed: Schema.Int,
  })
);

const trial = Schema.decodeUnknownSync(
  Schema.Struct({
    ...corpus,
    control: Text,
    difference: Schema.optionalKey(
      Schema.Struct({
        barrier: Schema.optionalKey(Nonnegative),
        reason: Text,
        step: Schema.optionalKey(Nonnegative),
        subject: Schema.optionalKey(Text),
      })
    ),
    guard: Schema.optionalKey(
      Schema.Struct({
        guards: Schema.Array(Schema.Struct({ file: Text, title: Text })).check(
          Schema.isMinLength(1)
        ),
        row: Text,
      })
    ),
    op: Schema.Literals(["killed", "survived"]),
    pids: Schema.Tuple([Positive, Positive]),
    request: Schema.optionalKey(Schema.JsonObject),
  })
);

const completion = Schema.decodeUnknownSync(
  Schema.Struct({
    elapsedMs: Positive,
    invalid: Schema.Literal(0),
    killed: Nonnegative,
    op: Schema.Literal("sensitivity-complete"),
    survived: Nonnegative,
  })
);

const markdownCell = (text: string) =>
  text.replaceAll("|", String.raw`\|`).replaceAll(/\r?\n/gu, " ");

const caught = (line: string) => {
  const [id, rule, mutation, guard, outcome, failure] = line
    .slice(2)
    .split(" | ");

  assert.ok(
    line.startsWith("| ") &&
      id &&
      rule &&
      mutation &&
      guard &&
      outcome === "**caught**" &&
      failure?.trim(),
    `Incomplete named guard row: ${line}`
  );

  return { failure, guard, id };
};

const originalGuardNames = (results: string) => {
  const names = new Map<string, string>();

  for (const line of results.split("\n")) {
    if (/^\| [A-Z]\d+\w* \| /u.test(line)) {
      const { guard, id } = caught(line);

      assert.ok(!names.has(id), `Duplicate pinned guard ${id}`);
      names.set(id, guard);
    }
  }

  assert.equal(names.size, 86, "Expected all 86 pinned guard rows");

  return names;
};

const digestCorpus = (hashes: readonly string[]) =>
  createHash("sha256").update(hashes.join("\n")).digest("hex");

const guardEvidence = (
  { control, guard }: ReturnType<typeof trial>,
  expected: string | undefined
) => {
  if (control === filingControl) {
    assert.equal(guard, undefined, "Unexpected named guard for filing witness");

    return "Purpose-built raw filing replay witness";
  }

  assert.ok(guard && expected, `Missing named guard for ${control}`);

  const named = guard.guards
    .map(({ file, title }) => `\`${file}\`: "${markdownCell(title)}"`)
    .join("<br>");

  const failure = caught(guard.row);

  assert.equal(named, expected, `Wrong named guards for ${control}`);
  assert.equal(failure.guard, expected, `Wrong guard row for ${control}`);
  assert.equal(failure.id, control, `Guard row for the wrong control`);

  return `${named}<br>First failure: ${failure.failure}`;
};

export const sensitivityReport = (
  input: string,
  pinnedBase: string,
  guards: ReadonlyMap<string, string>
) => {
  const rows = input
    .trimEnd()
    .split("\n")
    .map((line) => record(line));

  const [isolationRow, baselineRow] = rows;

  assert.ok(
    rows.every(({ base }) => base === pinnedBase),
    "Wrong sensitivity base"
  );
  isolation(isolationRow);
  const clean = baseline(baselineRow);

  assert.equal(clean.count, corpusCount, "Incomplete sensitivity corpus");

  const hashes = generateCorpus(clean.seed, clean.count).map(hashScript);
  const filingHash = hashScript(filingReplayScript);

  assert.equal(clean.corpusHash, digestCorpus(hashes), "Wrong baseline corpus");

  const seen = new Set<string>();
  const table: string[] = [];
  let killed = 0;
  let survived = 0;

  for (const row of rows.slice(2, -1)) {
    assert.notEqual(
      row.op,
      "invalid",
      `Invalid trial ${row.control}: ${row.detail}`
    );

    const result = trial(row);
    const { control, count, difference, op, pids, request } = result;
    const filing = control === filingControl;
    const expected = guards.get(control);

    assert.ok(filing || expected !== undefined, `Unknown trial ${control}`);
    assert.ok(!seen.has(control), `Duplicate trial ${control}`);
    seen.add(control);

    assert.notEqual(...pids, `Trial ${control} reused a process on both sides`);

    const expectedHashes = filing ? [filingHash] : hashes;

    assert.equal(count, expectedHashes.length, `Incomplete trial ${control}`);
    assert.equal(
      result.corpusHash,
      filing ? digestCorpus(expectedHashes) : clean.corpusHash,
      `Wrong corpus for ${control}`
    );

    let observation = "No transcript difference";

    if (op === "killed") {
      assert.ok(
        difference && request,
        `Missing divergence evidence for ${control}`
      );
      const { seq, scriptHash } = decodeRunRequest(request);
      assert.equal(
        scriptHash,
        expectedHashes[seq],
        `Wrong divergence script for ${control}`
      );
      assert.ok(
        !filing ||
          difference.reason.includes("filing replay requires two raw attempts"),
        "Wrong filing replay witness"
      );

      const location = [
        difference.barrier === undefined ? "" : `barrier ${difference.barrier}`,
        difference.step === undefined ? "" : `step ${difference.step}`,
        difference.subject ?? "",
      ].filter(Boolean);

      observation = `${difference.reason}${location.length ? ` (${location.join(", ")})` : ""}; script ${seq + 1} (\`${scriptHash}\`)`;
    } else {
      assert.ok(
        !filing && difference === undefined && request === undefined,
        `Malformed survival evidence for ${control}`
      );
    }

    if (!filing) {
      if (op === "killed") {
        killed += 1;
      } else {
        survived += 1;
      }
    }

    const evidence = guardEvidence(result, expected);
    table.push(
      `| ${control} | ${filing ? "Fixed script" : clean.seed} | ${count} | **${op}** | ${markdownCell(observation)} | ${evidence} |`
    );
  }

  for (const control of [...guards.keys(), filingControl]) {
    assert.ok(seen.has(control), `Missing trial ${control}`);
  }

  const done = completion(rows.at(-1));

  assert.equal(done.killed, killed, "Wrong killed total");
  assert.equal(done.survived, survived, "Wrong survived total");

  return [
    "# Oracle sensitivity",
    "",
    `On \`sem-base\` (\`${pinnedBase}\`), the two-process oracle killed **${killed}/${guards.size}** original controls; **${survived}** survived, with **${done.invalid}** invalid and **0** unrun. The extra \`${filingControl}\` witness was killed and is not part of the original-control totals.`,
    "",
    `The pristine base/base comparison passed all ${clean.count} scripts at seed ${clean.seed} (corpus SHA-256: \`${clean.corpusHash}\`); the filing replay also matched after a stateful predecessor. For each mutant the runner restored the original files after both fresh child processes finished. It reused the script corpus, not either process's observations. Admission took ${done.elapsedMs} ms.`,
    "",
    "Each survivor matched across its entire stated corpus despite the named original guard passing on pristine code and failing under the mutant. This is a limit of the measured oracle coverage, not evidence that the guard is redundant. Script indices below are one-based. This campaign is separate from the 2,000-script base/base gate.",
    "",
    "| Control | Seed | Scripts | Oracle | First oracle difference | Original guard evidence |",
    "| --- | --- | --- | --- | --- | --- |",
    ...table,
    "",
  ].join("\n");
};

if (import.meta.main) {
  const [input, extra] = process.argv.slice(2);

  assert.ok(
    input !== undefined && extra === undefined,
    "Usage: node tools/oracle-sensitivity.ts ADMISSION.jsonl"
  );

  const root = path.resolve(import.meta.dirname, "..");
  const pinnedBase = resolveSemBase(root);
  const source = gitText(root, ["show", `${pinnedBase}:${originalResults}`]);

  process.stdout.write(
    sensitivityReport(
      readFileSync(input, "utf-8"),
      pinnedBase,
      originalGuardNames(source)
    )
  );
}
