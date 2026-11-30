import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  aggregateBudget,
  compareBudget,
  gates,
  parseBudget,
  readCommittedBudget,
  runBudget,
} from "./budget.ts";
import type { Observation } from "./budget.ts";

const site = (gate: Observation["gate"], file: string): Observation => ({
  column: 4,
  file,
  gate,
  line: 23,
  message: "fixture violation",
});

const actual = (...observations: Observation[]) =>
  aggregateBudget([{ gates, observations }]);

const mailroom = "src/platform/mailroom.ts";
const pump = "src/platform/mailroom/pump.ts";
const station = "src/platform/station.ts";
const unexpectedProvider = () => assert.fail("entered gate collection");

test("the ratchet counts within a gate and owner, regardless of file moves", () => {
  const baseline = actual(site("G1", mailroom), site("L2", station)).counts;

  assert.deepEqual(compareBudget(actual(), baseline, baseline), []);
  assert.deepEqual(
    compareBudget(
      actual(site("G1", pump), site("L2", station)),
      baseline,
      baseline
    ),
    []
  );

  assert.deepEqual(
    compareBudget(actual(site("G1", station)), baseline, baseline),
    ["G1 W1-b: 1 observations exceed 0", `  ${station}:23:4: fixture violation`]
  );

  assert.deepEqual(
    compareBudget(actual(site("L2", pump)), baseline, baseline),
    ["L2 W1-a: 1 observations exceed 0", `  ${pump}:23:4: fixture violation`]
  );
});

test("missing guards, unowned sources, missing counts and unknown owners are not zero", () => {
  assert.throws(() => aggregateBudget([]), /Missing guard provider: G1/u);
  assert.throws(
    () =>
      aggregateBudget([
        { gates: ["G1"], observations: [] },
        { gates, observations: [] },
      ]),
    /Duplicate provider for G1/u
  );
  assert.throws(
    () =>
      aggregateBudget([
        { gates: ["G1"], observations: [site("G2", mailroom)] },
      ]),
    /Provider did not declare G2/u
  );
  assert.throws(() => actual(site("L1", "src/new.ts")), /expected one owner/u);

  const { G1: ignored, ...missingGate } = actual().counts;
  assert.equal(ignored["W1-a"], 0);
  assert.throws(() => parseBudget(JSON.stringify(missingGate)), /G1/u);
  assert.throws(
    () => parseBudget(JSON.stringify({ ...missingGate, G1: {} })),
    /W1-a/u
  );
  assert.throws(
    () =>
      parseBudget(
        JSON.stringify({ ...missingGate, G1: { ...ignored, another: 0 } })
      ),
    /another/u
  );
});

test("a candidate commit cannot raise its promise together with the observed code", (t) => {
  const worktree = mkdtempSync(path.join(tmpdir(), "directorate-budget-"));

  t.after(() => rmSync(worktree, { force: true, recursive: true }));

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: worktree,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });

  git("init", "--quiet");
  git("config", "user.email", "checks@example.invalid");
  git("config", "user.name", "Ratchet Test");
  git("config", "commit.gpgsign", "false");
  mkdirSync(path.join(worktree, "refactor"));

  const file = path.join(worktree, "refactor/budget.json");
  const base = actual(site("G1", mailroom)).counts;
  writeFileSync(file, JSON.stringify(base));
  git("add", ".");
  git("commit", "--quiet", "-m", "authoritative");

  const authoritative = git("rev-parse", "HEAD").trim();

  const increased = actual(site("G1", mailroom), {
    ...site("G1", pump),
    line: 24,
  });

  writeFileSync(file, JSON.stringify(increased.counts));
  writeFileSync(
    path.join(worktree, "candidate.ts"),
    "export const newViolation = 1;"
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "candidate raises budget");

  assert.throws(
    () => runBudget({ mode: "check", worktree }, unexpectedProvider),
    /requires an authoritative committed ref/u
  );
  assert.throws(
    () => runBudget({ mode: "init", worktree }, unexpectedProvider),
    /initialization requires a tree without a budget/u
  );

  assert.deepEqual(
    compareBudget(
      increased,
      readCommittedBudget(worktree, "HEAD"),
      readCommittedBudget(worktree, authoritative)
    ),
    [
      "G1 W1-a: budget increased from 1 (committed) to 2",
      "G1 W1-a: 2 observations exceed 1",
      `  ${mailroom}:23:4: fixture violation`,
      `  ${pump}:24:4: fixture violation`,
    ]
  );

  assert.deepEqual(compareBudget(actual(), increased.counts, base), [
    "G1 W1-a: budget increased from 1 (committed) to 2",
  ]);
});
