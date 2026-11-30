import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parseBudget } from "../../packages/opencode-directorate/tools/budget-schema.ts";
import {
  collectBaseline,
  outputPath,
  packagePath,
  readArtifacts,
  renderBaseline,
  repo,
} from "./baseline.ts";
import { budgetFile, git } from "./budget-history.ts";
import { foundationSeed } from "./foundation-seed.ts";

const inputs = readArtifacts(repo);

const seedBudget = () =>
  parseBudget(
    git(repo, ["cat-file", "blob", `${foundationSeed}:${budgetFile}`])
  );

test("regenerates the audited baseline with all ownership units and real source coverage", async () => {
  const report = await collectBaseline(repo, inputs);
  const { totals, units } = report;

  assert.equal(
    renderBaseline(repo, report),
    readFileSync(path.join(repo, outputPath), "utf-8")
  );
  assert.equal(totals.modules, 98);
  assert.equal(totals.lines, 33_408);
  assert.equal(totals.G1.blocks, 2053);
  assert.equal(totals.G1.lines, 3726);
  assert.equal(
    totals.G1.lines + totals.G1.heuristicOnly - totals.G1.parsedOnly,
    3743
  );
  assert.deepEqual(
    Object.keys(units),
    [...new Set(Object.values(inputs.ownership.owners))].toSorted()
  );
  assert.equal(
    Object.values(units).reduce((sum, unit) => sum + unit.modules, 0),
    totals.modules
  );
  assert.equal(totals.G4.resolvedSealCalls, 19);
  assert.equal(totals.G4.unownedCalls, 0);
  assert.ok(totals.G8.duplicateExportSites > totals.G8.distinctCollisionSites);
  assert.equal(
    report.boundaryExportCollisions.find(
      ({ name }) => name === "DirectorateRpc"
    )?.distinctDeclarations,
    1
  );
  assert.equal(
    report.boundaryExportCollisions.find(({ name }) => name === "Seat")
      ?.distinctDeclarations,
    2
  );
  assert.ok(
    !report.boundaryExportCollisions.some(({ name }) => name === "default")
  );
  assert.deepEqual(report.examScopes.package?.owners, ["W3-a"]);
  assert.equal(totals.G9.gradedScopes, 11);
  assert.deepEqual(report.examScopes.records?.score, {
    earned: 69,
    possible: 77,
  });
  assert.deepEqual(units["W2-d"]?.G9.ship, { earned: 127, possible: 143 });
  assert.deepEqual(units["W2-e"]?.G9.ship, units["W2-d"]?.G9.ship);
  assert.deepEqual(units["W3-b"]?.G9, {});
  assert.equal(totals.G3.violations, null);
  assert.equal(totals.G5.violations, null);
  assert.equal(totals.G6.violations, null);
  assert.equal(totals.L4.violations, null);
  assert.deepEqual(report.foundationBudget, {
    counts: seedBudget(),
    seed: foundationSeed,
  });
});

test("the historical report survives a source move and lower budget in the checkout", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "directorate-baseline-git-"));

  t.after(() => rmSync(root, { force: true, recursive: true }));
  execFileSync(
    "git",
    ["clone", "--quiet", "--shared", "--no-checkout", repo, root],
    { stdio: "pipe" }
  );

  const put = (file: string, text: string) => {
    const target = path.join(root, file);

    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  };

  // The live checkout no longer has src/exclusions.ts (now in src/moved.ts).
  const original = execFileSync(
    "git",
    ["show", `sem-base:${packagePath}/src/exclusions.ts`],
    {
      cwd: root,
      encoding: "utf-8",
    }
  );

  put(`${packagePath}/src/moved.ts`, `${original}\nexport const liveOnly = 1;`);
  put(
    `${packagePath}/tsconfig.json`,
    "not the historical compiler configuration"
  );
  put(
    `${packagePath}/test/architecture-graph.ts`,
    'throw new Error("live layout must not run");'
  );
  put("refactor/ownership.json", '{"owners":{"src/moved.ts":"orchestrator"}}');
  put("refactor/audit/mechanical.json", JSON.stringify(inputs.mechanical));
  put("refactor/ledger/baseline.json", JSON.stringify(inputs.ledger));
  put("refactor/exam/scores.json", JSON.stringify(inputs.scores));
  const counts = seedBudget();

  assert.ok(counts.G1["W1-a"] > 0);
  put(
    budgetFile,
    JSON.stringify({ ...counts, G1: { ...counts.G1, "W1-a": 0 } })
  );

  for (const dir of ["node_modules", `${packagePath}/node_modules`]) {
    symlinkSync(path.join(repo, dir), path.join(root, dir), "dir");
  }

  const report = await collectBaseline(root, readArtifacts(root));

  assert.equal(
    renderBaseline(repo, report),
    readFileSync(path.join(repo, outputPath), "utf-8")
  );
});

test("rejects mismatched provenance, a missing module, a changed ledger body, and a corrupt grade", async () => {
  const [first, ...rows] = inputs.ledger.rows;

  assert.ok(first);
  await assert.rejects(
    () =>
      collectBaseline(repo, {
        ...inputs,
        mechanical: { ...inputs.mechanical, baseline: "not-sem-base" },
      }),
    /both artifacts pinned to sem-base/u
  );
  await assert.rejects(
    () =>
      collectBaseline(repo, {
        ...inputs,
        mechanical: {
          ...inputs.mechanical,
          files: inputs.mechanical.files.slice(1),
        },
      }),
    /Mechanical detector: inventory mismatch.*src\/exclusions\.ts/u
  );

  await assert.rejects(
    () =>
      collectBaseline(repo, {
        ...inputs,
        ledger: {
          ...inputs.ledger,
          rows: [
            { ...first, text: "same coordinates, different comment body" },
            ...rows,
          ],
        },
      }),
    /src\/exclusions\.ts:1:1-1: missing ledger block or different comment body/u
  );
  await assert.rejects(
    () =>
      collectBaseline(repo, {
        ...inputs,
        scores: { ...inputs.scores, ship: { earned: 144, possible: 143 } },
      }),
    /scores\.json: ship must have integer earned and possible/u
  );
});
