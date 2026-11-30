import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  collectBaseline,
  outputPath,
  readArtifacts,
  renderBaseline,
  repo,
} from "./baseline.ts";

const inputs = readArtifacts(repo);

test("regenerates the audited baseline with all ownership units and real source coverage", () => {
  const report = collectBaseline(repo, inputs);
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
  assert.deepEqual(report.examScopes.package?.owners, ["W3-a"]);
  assert.equal(report.examScopes.package?.score, null);
  assert.equal(totals.G3.violations, null);
  assert.equal(totals.G5.violations, null);
  assert.equal(totals.G6.violations, null);
  assert.equal(totals.L4.violations, null);
});

test("rejects missing module inventory and changed ledger content at an unchanged range", () => {
  const [first, ...rows] = inputs.ledger.rows;

  assert.ok(first);
  assert.throws(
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

  assert.throws(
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
});
