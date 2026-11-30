import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  ciScripts,
  filingReplayScript,
  generateCorpus,
  sensitivityCount,
} from "../packages/opencode-directorate/test/blackbox/corpus.ts";
import {
  decodeRunRequest,
  hashScript,
} from "../packages/opencode-directorate/test/blackbox/script.ts";
import { gitText, resolveSemBase } from "./refactor/pinned.ts";

const originalResults =
  "packages/opencode-directorate/test/controls/RESULTS.md";

const filingControl = "fresh-on-replay";

const filingTime = "2026-01-01T00:00:00.000Z";

const filingId = "msg_b76daa800001pbHBJnQZD8kspC";

const filingReason =
  "candidate: filing replay requires two raw attempts with the same ID and one admission";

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

const filingIds = (
  side: string,
  rows: Json | undefined,
  phases: readonly string[]
) => {
  const fixture = filingReplayScript.steps.find(
    (step) => step.op === "seedStored"
  );

  assert.ok(fixture, "Missing fixed filing replay fixture");
  assert.ok(
    Array.isArray(rows) && rows.length === phases.length,
    `Incomplete raw ${side} filing sequence`
  );

  return rows.map((row: Json, index) => {
    assert.ok(
      object(row) &&
        row.phase === phases[index] &&
        row.seal === fixture.seal &&
        row.at === filingTime &&
        text(row.id),
      `Invalid raw ${side} filing observation ${index + 1}`
    );

    return row.id;
  });
};

const filingEvidence = (filing: Json | undefined, difference: JsonObject) => {
  assert.equal(difference.reason, filingReason, "Wrong filing replay verdict");
  assert.equal(
    difference.base,
    undefined,
    "Base event cannot be the filing replay verdict"
  );
  assert.ok(object(filing), "Missing raw filing replay evidence");

  const [first, admitted, replay] = filingIds("base", filing.base, [
    "attempt",
    "admitted",
    "attempt",
  ]);

  const [nextFirst, nextAdmitted, nextReplay, replayAdmitted] = filingIds(
    "candidate",
    filing.candidate,
    ["attempt", "admitted", "attempt", "admitted"]
  );

  assert.ok(
    first === filingId && admitted === filingId && replay === filingId,
    "Base filing attempts and admission did not use the fixed raw ID"
  );
  assert.ok(
    nextFirst !== nextReplay &&
      nextFirst === nextAdmitted &&
      nextReplay === replayAdmitted,
    "Candidate filing attempts did not use distinct raw IDs with matching admissions"
  );

  return `; base ID \`${first}\` attempted twice and admitted once; mutant IDs \`${nextFirst}\` and \`${nextReplay}\` each attempted and admitted`;
};

const divergence = (
  control: string,
  { difference, filing, request }: JsonObject,
  expectedHashes: readonly string[]
) => {
  assert.ok(
    object(difference) && text(difference.reason) && object(request),
    `Missing divergence evidence for ${control}`
  );
  assert.ok(
    !difference.reason.trimStart().startsWith("base:"),
    `Base-side error is not a kill for ${control}`
  );

  const { seq, scriptHash } = decodeRunRequest(request);
  assert.equal(
    scriptHash,
    expectedHashes[seq],
    `Wrong divergence script for ${control}`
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

  const replay =
    control === filingControl ? filingEvidence(filing, difference) : "";

  return `${difference.reason}${location.length ? ` (${location.join(", ")})` : ""}; script ${seq + 1} (\`${scriptHash}\`)${replay}`;
};

const cleanComparison = (label: string, row: JsonObject) => {
  processEvidence(label, row.pids);
  assert.equal(row.difference, undefined, `Unexpected difference in ${label}`);
  assert.equal(
    row.request,
    undefined,
    `Unexpected divergence request in ${label}`
  );
  assert.equal(
    row.filing,
    undefined,
    `Unexpected divergence filing evidence in ${label}`
  );
};

const verifyIsolation = (
  isolation: JsonObject | undefined,
  filingHash: string
) => {
  assert.ok(
    isolation?.op === "isolated" && isolation.count === 1,
    "Missing filing replay isolation evidence"
  );
  cleanComparison("filing replay isolation", isolation);
  assert.equal(
    isolation.corpusHash,
    digestCorpus([filingHash]),
    "Wrong filing replay isolation corpus"
  );

  const predecessor = ciScripts.find((script) => script !== filingReplayScript);

  assert.ok(predecessor, "Missing stateful predecessor script");
  assert.equal(
    isolation.predecessorHash,
    hashScript(predecessor),
    "Wrong filing replay isolation predecessor"
  );

  return isolation.predecessorHash;
};

const verifyRestoration = (control: string, row: JsonObject) => {
  processEvidence(control, row.pids);
  assert.equal(
    row.restored,
    true,
    `Missing verified restoration for ${control}`
  );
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
  const filingHash = hashScript(filingReplayScript);
  const predecessorHash = verifyIsolation(isolation, filingHash);

  assert.ok(
    clean?.op === "sensitivity-baseline" && integer(clean.seed),
    "Missing sensitivity baseline"
  );
  cleanComparison("sensitivity baseline", clean);
  assert.equal(
    clean.guardsBaseline,
    "passed",
    "Missing passing original guard baseline"
  );
  assert.equal(clean.count, sensitivityCount, "Incomplete sensitivity corpus");

  const hashes = generateCorpus(clean.seed, clean.count).map(hashScript);
  assert.equal(clean.corpusHash, digestCorpus(hashes), "Wrong baseline corpus");

  const seen = new Set<string>();
  const table: string[] = [];
  let killed = 0;
  let survived = 0;

  for (const row of rows.slice(2, -1)) {
    const { control, corpusHash, count, difference, guard, detail, op } = row;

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

    verifyRestoration(control, row);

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
        filing ||
          difference !== undefined ||
          row.request !== undefined ||
          row.filing !== undefined,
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
    `The original guards passed on pristine code. Two independent processes agreed on all ${clean.count} base/base scripts at seed ${clean.seed} (corpus SHA-256: \`${clean.corpusHash}\`): the filing replay, every fixed probe, and five generated Dispatch/Ship schedules. The fixed filing replay also matched with and without the stateful predecessor \`${predecessorHash}\`. For each mutant the runner verified the original bytes were restored after both fresh child processes finished. It reused the script corpus, not either process's observations. Admission took ${elapsedMs} ms.`,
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
