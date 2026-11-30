import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  scanTree,
  withArchitectureProject,
} from "../../packages/opencode-directorate/test/architecture-graph.ts";
import {
  aggregateBudget,
  compareBudget,
  gates,
  observeProjectBudget,
  parseBudget,
  runBudget,
  verifyBudgetPromises,
} from "./budget.ts";
import type { Budget, Observation } from "./budget.ts";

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

test("G8 locates public aliases, external stars and non-host defaults in the compiler budget", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "directorate-exports-"));
  const src = path.join(root, "src");

  t.after(() => rmSync(root, { force: true, recursive: true }));

  const write = (file: string, text: string) => {
    const destination = path.join(root, file);

    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, `${text}\n`);
  };

  write("package.json", '{"type":"module"}');
  write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        allowImportingTsExtensions: true,
        module: "NodeNext",
        noEmit: true,
        strict: true,
        target: "ESNext",
        types: [],
      },
      include: ["src/**/*.ts"],
    })
  );
  write(
    "layout/root.json",
    '{"description":"root","files":{"index.ts":"host"}}'
  );
  write("external.ts", "export const starred = 1;");
  write("decoy.ts", "export const somethingElse = 2;");
  write("src/platform/internal.ts", "export const original = 3, direct = 4;");
  write(
    "src/platform/platform.ts",
    'export { original, direct } from "./internal.ts";'
  );
  write(
    "src/feature/agents/agents.ts",
    '\nexport { original as renamed } from "../../platform/platform.ts";'
  );
  write(
    "src/exclusions.ts",
    'import { renamed as local } from "./feature/agents/agents.ts";\nexport { local as renamed };'
  );
  write(
    "src/index.ts",
    'export * from "../decoy.ts";\nexport { direct } from "./platform/platform.ts";\nexport * from "../external.ts";\nexport default 5;'
  );
  write("src/gui.ts", 'export { default } from "./rpc.ts";');
  write("src/tui.ts", "export default 7;");
  write("src/rpc.ts", "\nexport default 8;");

  const observe = () =>
    withArchitectureProject(root, (project) => {
      assert.deepEqual(project.program.getSemanticDiagnostics(), []);

      return observeProjectBudget(project, root, scanTree(src), () => ({
        gates: ["G3", "G4", "G5"],
        observations: [],
      })).flatMap(({ observations }) =>
        observations.filter(({ gate }) => gate === "G8")
      );
    });

  assert.deepEqual(observe(), []);

  const ship = "src/workflow/ship/ship.ts";

  write(
    ship,
    "export default 9;\nexport const direct = 10;\nexport const renamed = 11;\nexport const starred = 12;"
  );

  const observations = observe();

  assert.deepEqual(
    observations.map(({ message, file, line, column }) => [
      message.split(" ")[0],
      file,
      line,
      column,
    ]),
    [
      ["default", "src/rpc.ts", 2, 1],
      ["default", ship, 1, 1],
      ["direct", "src/platform/internal.ts", 1, 28],
      ["direct", ship, 2, 14],
      ["renamed", "src/feature/agents/agents.ts", 2, 10],
      ["renamed", ship, 3, 14],
      ["starred", "src/index.ts", 3, 1],
      ["starred", ship, 4, 14],
    ]
  );

  assert.equal(
    observations[0]?.message,
    "default collides with a distinct boundary export (exposed by rpc.ts)"
  );
  assert.equal(
    observations[4]?.message,
    "renamed collides with a distinct boundary export (exposed by exclusions.ts, feature/agents/agents.ts)"
  );
});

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

const repository = (t: TestContext, baseline: Budget) => {
  const worktree = mkdtempSync(path.join(tmpdir(), "directorate-budget-"));

  t.after(() => rmSync(worktree, { force: true, recursive: true }));

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: worktree,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });

  git("init", "--quiet", "-b", "main");
  git("config", "user.email", "checks@example.invalid");
  git("config", "user.name", "Ratchet Test");
  git("config", "commit.gpgsign", "false");
  mkdirSync(path.join(worktree, "refactor"));

  const file = path.join(worktree, "refactor/budget.json");
  const put = (budget: Budget) => writeFileSync(file, JSON.stringify(budget));

  const commit = (message: string) => {
    git("add", ".");
    git("commit", "--quiet", "-m", message);

    return git("rev-parse", "HEAD").trim();
  };

  put(baseline);

  const seed = commit("foundation seed");

  return { commit, file, git, put, seed, worktree };
};

test("inflation in an earlier commit still fails at an unrelated tip, with or without an extra ref", (t) => {
  const base = actual(site("G1", mailroom)).counts;
  const { commit, git, put, seed, worktree } = repository(t, base);

  const increased = actual(site("G1", mailroom), {
    ...site("G1", pump),
    line: 24,
  });

  put(increased.counts);
  writeFileSync(
    path.join(worktree, "candidate.ts"),
    "export const newViolation = 1;"
  );
  const inflation = commit("candidate raises budget alongside code");
  git("commit", "--quiet", "--allow-empty", "-m", "unrelated tip");

  assert.throws(
    () => runBudget({ mode: "init", worktree }, unexpectedProvider),
    /initialization is disabled after pinning the seed/u
  );

  const rejectsInflation = (error: Error) => {
    assert.match(error.message, /Committed budget inflation/u);
    assert.ok(error.message.includes(inflation));
    assert.match(
      error.message,
      /G1 W1-a: budget increased from 1 \(committed\) to 2/u
    );

    return true;
  };

  assert.throws(() => verifyBudgetPromises(worktree, seed), rejectsInflation);
  assert.throws(
    () =>
      runBudget(
        { against: "HEAD", mode: "check", seed, worktree },
        unexpectedProvider
      ),
    rejectsInflation
  );

  const moduleUrl = new URL("budget.ts", import.meta.url).href;

  const cli = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runBudget } from ${JSON.stringify(moduleUrl)};
       const [, seed, worktree] = process.argv;
       runBudget({ mode: "check", seed, worktree }, () => { throw new Error("unexpected collection"); });`,
      seed,
      worktree,
    ],
    {
      encoding: "utf-8",
      env: { ...process.env, SEM_BUDGET_BASE: "HEAD" },
    }
  );

  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /Committed budget inflation/u);

  // A repair at a later tip also does not turn the inflated commit into history we trust.
  put(base);
  commit("restore budget");
  assert.throws(() => verifyBudgetPromises(worktree, seed), rejectsInflation);

  assert.deepEqual(compareBudget(increased, increased.counts, base), [
    "G1 W1-a: budget increased from 1 (committed) to 2",
    "G1 W1-a: 2 observations exceed 1",
    `  ${mailroom}:23:4: fixture violation`,
    `  ${pump}:24:4: fixture violation`,
  ]);

  assert.deepEqual(compareBudget(actual(), increased.counts, base), [
    "G1 W1-a: budget increased from 1 (committed) to 2",
  ]);
});

test("decreases ratchet without configuration, and staging cannot hide an increase", (t) => {
  const base = actual(site("G1", mailroom), site("G1", pump)).counts;
  const lower = actual(site("G1", mailroom)).counts;
  const { commit, git, put, seed, worktree } = repository(t, base);

  assert.deepEqual(verifyBudgetPromises(worktree, seed).authoritative, base);
  put(lower);
  git("add", ".");
  assert.deepEqual(verifyBudgetPromises(worktree, seed).candidate, lower);
  assert.deepEqual(verifyBudgetPromises(worktree, seed).authoritative, base);

  commit("tighten budget");
  assert.deepEqual(verifyBudgetPromises(worktree, seed).authoritative, lower);
  assert.deepEqual(
    verifyBudgetPromises(worktree, seed, seed).authoritative,
    lower
  );

  put(base);
  assert.throws(
    () => verifyBudgetPromises(worktree, seed),
    /worktree budget exceeds committed limits/u
  );
  git("add", ".");
  put(lower);
  assert.throws(
    () => verifyBudgetPromises(worktree, seed),
    /staged budget exceeds committed limits/u
  );
});

test("a merge and an independent extra cap honor both lane decreases", (t) => {
  const first = site("G1", mailroom);
  const second = site("G1", station);
  const base = actual(first, second).counts;
  const keptFirst = actual(first).counts;
  const keptSecond = actual(second).counts;
  const both = actual().counts;
  const { commit, git, put, seed, worktree } = repository(t, base);

  git("switch", "-c", "other");
  put(keptSecond);
  const other = commit("other lane decreases its unit");

  git("switch", "main");
  put(keptFirst);
  const main = commit("main lane decreases its unit");

  assert.deepEqual(
    verifyBudgetPromises(worktree, seed).authoritative,
    keptFirst
  );
  assert.throws(
    () => verifyBudgetPromises(worktree, seed, other),
    /staged budget exceeds committed limits/u
  );
  assert.throws(() => git("merge", "--no-commit", "--no-ff", "other"));

  put(keptFirst);
  git("add", ".");
  assert.throws(
    () => verifyBudgetPromises(worktree, seed),
    /staged budget exceeds committed limits/u
  );

  put(both);
  git("add", ".");
  assert.deepEqual(verifyBudgetPromises(worktree, seed).authoritative, both);
  const merged = commit("merge both lane decreases");
  assert.equal(
    git("rev-list", "--parents", "-1", merged).trim(),
    `${merged} ${main} ${other}`
  );
  assert.deepEqual(verifyBudgetPromises(worktree, seed).authoritative, both);
});

test("missing or malformed history and non-immutable or unrelated seeds fail", (t) => {
  const base = actual().counts;
  const { commit, file, git, put, seed, worktree } = repository(t, base);

  assert.throws(() => verifyBudgetPromises(worktree, "HEAD"), /full SHA/u);
  assert.throws(
    () => verifyBudgetPromises(worktree, "0".repeat(40)),
    /missing from Git/u
  );

  git("switch", "--orphan", "unseeded");
  mkdirSync(path.dirname(file));
  put(base);
  commit("unrelated budget");
  assert.throws(
    () => verifyBudgetPromises(worktree, seed),
    /Incomplete budget history/u
  );
  git("switch", "main");

  git("rm", "--cached", "refactor/budget.json");
  assert.throws(
    () => verifyBudgetPromises(worktree, seed),
    /Missing or non-file budget at :0:/u
  );
  git("add", ".");

  writeFileSync(file, "{}");
  const damaged = commit("malformed budget");
  put(base);
  commit("correct the budget");
  assert.throws(() => verifyBudgetPromises(worktree, seed), {
    message: `Invalid budget at ${damaged}`,
  });
});
