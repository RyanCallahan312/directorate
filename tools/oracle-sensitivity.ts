import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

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

interface JsonObject {
  readonly [key: string]: Json;
}

type Json = string | number | boolean | null | readonly Json[] | JsonObject;

const object = (value: Json | undefined): value is JsonObject =>
  value instanceof Object && !Array.isArray(value);

const integer = (value: Json | undefined): value is number =>
  Number.isSafeInteger(value);

const text = (value: Json | undefined): value is string =>
  !(value instanceof Object) && String(value) === value && value.trim() !== "";

const record = (line: string) => {
  const parsed: Json = JSON.parse(line);

  assert.ok(object(parsed), "Expected an admission evidence object");

  return parsed;
};

const markdownCell = (value: string) =>
  value.replaceAll("|", String.raw`\|`).replaceAll(/\r?\n/gu, " ");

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
  control: string,
  guard: Json | undefined,
  expected: string | undefined
) => {
  if (control === filingControl) {
    assert.equal(guard, undefined, "Unexpected named guard for filing witness");

    return "Purpose-built raw filing replay witness";
  }

  assert.ok(
    expected && object(guard) && Array.isArray(guard.guards) && text(guard.row),
    `Missing named guard for ${control}`
  );

  const named = guard.guards
    .map((entry: Json) => {
      assert.ok(
        object(entry) && text(entry.file) && text(entry.title),
        `Invalid named guard for ${control}`
      );

      return `\`${entry.file}\`: "${markdownCell(entry.title)}"`;
    })
    .join("<br>");

  const failure = caught(guard.row);

  assert.equal(named, expected, `Wrong named guards for ${control}`);
  assert.equal(failure.guard, expected, `Wrong guard row for ${control}`);
  assert.equal(failure.id, control, `Guard row for the wrong control`);

  return `${named}<br>First failure: ${failure.failure}`;
};

const processEvidence = (control: string, pids: Json | undefined) => {
  assert.ok(
    Array.isArray(pids) &&
      pids.length === 2 &&
      pids.every((pid: Json) => integer(pid) && pid > 0) &&
      pids[0] !== pids[1],
    `Missing independent process evidence for ${control}`
  );
};

const divergence = (
  control: string,
  { difference, request }: JsonObject,
  expectedHashes: readonly string[]
) => {
  assert.ok(
    object(difference) && text(difference.reason) && object(request),
    `Missing divergence evidence for ${control}`
  );
  const { seq, scriptHash } = decodeRunRequest(request);
  assert.equal(
    scriptHash,
    expectedHashes[seq],
    `Wrong divergence script for ${control}`
  );
  assert.ok(
    control !== filingControl ||
      difference.reason.includes("filing replay requires two raw attempts"),
    "Wrong filing replay witness"
  );

  const { barrier, step, subject } = difference;

  assert.ok(
    (barrier === undefined || (integer(barrier) && barrier >= 0)) &&
      (step === undefined || (integer(step) && step >= 0)) &&
      (subject === undefined || text(subject)),
    `Invalid divergence location for ${control}`
  );

  const location = [
    barrier === undefined ? "" : `barrier ${barrier}`,
    step === undefined ? "" : `step ${step}`,
    subject ?? "",
  ].filter(Boolean);

  return `${difference.reason}${location.length ? ` (${location.join(", ")})` : ""}; script ${seq + 1} (\`${scriptHash}\`)`;
};

const completion = (
  done: JsonObject | undefined,
  killed: number,
  survived: number
) => {
  assert.ok(
    done?.op === "sensitivity-complete" &&
      integer(done.elapsedMs) &&
      done.elapsedMs > 0,
    "Missing sensitivity completion record"
  );
  assert.equal(
    done.invalid,
    0,
    "Sensitivity did not complete without invalid trials"
  );
  assert.equal(done.killed, killed, "Wrong killed total");
  assert.equal(done.survived, survived, "Wrong survived total");

  return done.elapsedMs;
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

  const [isolation, clean] = rows;

  assert.ok(
    rows.every(({ base }) => base === pinnedBase),
    "Wrong sensitivity base"
  );
  assert.ok(
    isolation?.op === "isolated" && isolation.count === 1,
    "Missing filing replay isolation evidence"
  );
  assert.ok(
    clean?.op === "sensitivity-baseline" && integer(clean.seed),
    "Missing sensitivity baseline"
  );
  assert.equal(clean.count, corpusCount, "Incomplete sensitivity corpus");

  const hashes = generateCorpus(clean.seed, clean.count).map(hashScript);
  const filingHash = hashScript(filingReplayScript);

  assert.equal(clean.corpusHash, digestCorpus(hashes), "Wrong baseline corpus");

  const seen = new Set<string>();
  const table: string[] = [];
  let killed = 0;
  let survived = 0;

  for (const row of rows.slice(2, -1)) {
    const {
      control,
      corpusHash,
      count,
      difference,
      guard,
      detail,
      op,
      pids,
      request,
    } = row;

    assert.ok(text(control), "Missing trial ID");
    assert.notEqual(op, "invalid", `Invalid trial ${control}: ${detail}`);
    assert.ok(
      op === "killed" || op === "survived",
      `Invalid outcome for ${control}`
    );

    const filing = control === filingControl;
    const expected = guards.get(control);

    assert.ok(filing || expected !== undefined, `Unknown trial ${control}`);
    assert.ok(!seen.has(control), `Duplicate trial ${control}`);
    seen.add(control);

    processEvidence(control, pids);

    const expectedHashes = filing ? [filingHash] : hashes;

    assert.equal(count, expectedHashes.length, `Incomplete trial ${control}`);
    assert.equal(
      corpusHash,
      filing ? digestCorpus(expectedHashes) : clean.corpusHash,
      `Wrong corpus for ${control}`
    );

    if (op === "killed") {
      killed += Number(!filing);
    } else {
      assert.equal(
        filing || difference !== undefined || request !== undefined,
        false,
        `Malformed survival evidence for ${control}`
      );
      survived += 1;
    }

    const observation =
      op === "killed"
        ? divergence(control, row, expectedHashes)
        : "No transcript difference";

    const evidence = guardEvidence(control, guard, expected);
    table.push(
      `| ${control} | ${filing ? "Fixed script" : clean.seed} | ${count} | **${op}** | ${markdownCell(observation)} | ${evidence} |`
    );
  }

  for (const control of [...guards.keys(), filingControl]) {
    assert.ok(seen.has(control), `Missing trial ${control}`);
  }

  const elapsedMs = completion(rows.at(-1), killed, survived);

  return [
    "# Oracle sensitivity",
    "",
    `On \`sem-base\` (\`${pinnedBase}\`), the two-process oracle killed **${killed}/${guards.size}** original controls; **${survived}** survived, with **0** invalid and **0** unrun. The extra \`${filingControl}\` witness was killed and is not part of the original-control totals.`,
    "",
    `The pristine base/base comparison passed all ${clean.count} scripts at seed ${clean.seed} (corpus SHA-256: \`${clean.corpusHash}\`); the filing replay also matched after a stateful predecessor. For each mutant the runner restored the original files after both fresh child processes finished. It reused the script corpus, not either process's observations. Admission took ${elapsedMs} ms.`,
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
