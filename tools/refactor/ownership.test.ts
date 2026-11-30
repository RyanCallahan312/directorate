import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { controls } from "../../packages/opencode-directorate/test/controls/catalog.ts";
import { ownershipCitations } from "./ownership-citations.ts";
import { chartOwner } from "./ownership-rules.ts";
import {
  buildOwnership,
  checkOwnership,
  packageDir,
  root,
  trackedPaths,
} from "./ownership.ts";

const tracked = trackedPaths(root);

const read = (file: string) =>
  readFileSync(
    path.join(
      root,
      file === "oxlint.config.ts" ? file : `${packageDir}/${file}`
    ),
    "utf-8"
  );

test("the committed manifest covers the Git inventory and follows actual source dependencies", () => {
  execFileSync(
    process.execPath,
    [path.join(root, "tools/refactor/ownership.ts"), "--check"],
    { cwd: path.join(root, packageDir) }
  );

  const inventory = execFileSync(
    "git",
    ["ls-files", "-z", "--", "src", "test"],
    {
      cwd: path.join(root, packageDir),
      encoding: "utf-8",
    }
  )
    .split("\0")
    .filter(Boolean)
    .toSorted();

  const {
    owners,
    dependents,
    controls: catalog,
    chartTests,
  } = buildOwnership(tracked, read, controls);

  assert.deepEqual(Object.keys(owners), inventory);
  assert.deepEqual(
    Object.keys(catalog).toSorted(),
    controls.map(({ id }) => id).toSorted()
  );
  assert.equal(
    Object.keys(chartTests).length,
    inventory.filter((file) => file.endsWith(".mmd")).length
  );

  assert.equal(owners["src/platform/platform.ts"], "orchestrator");
  assert.equal(owners["test/ship-property-support.ts"], "orchestrator");
  assert.equal(owners["test/plugin-review.test.ts"], "orchestrator");
  assert.equal(owners["src/index.ts"], "W3-a");
  assert.equal(owners["test/harness.test.ts"], "W3-b");
  assert.equal(owners["src/statecharts/05-directive-filing.mmd"], "W2-a");
  assert.equal(owners["src/statecharts/06-review-custody.mmd"], "W2-c");
  assert.equal(owners["src/statecharts/12-ship-child-notices.mmd"], "W2-d");
  assert.equal(owners["src/statecharts/20-settings-prefix.mmd"], "W2-a");
  assert.equal(owners["src/statecharts/33-pump.mmd"], "W1-a");

  assert.equal(catalog.D1?.owner, "W1-b");
  assert.equal(catalog.D1?.guards[0]?.file, "test/claims.test.ts");
  assert.deepEqual(dependents.config, [
    {
      sources: ["src/feature/agents/agent.ts"],
      usedBy: ["oxlint.config.ts"],
    },
  ]);

  const usedBy = (kind: keyof typeof dependents, source: string) =>
    dependents[kind].find(({ sources }) => sources.includes(source))?.usedBy ??
    [];

  // D1 mutates only Claims; its guard also depends on the host ids.
  assert.ok(!catalog.D1?.edits.includes("src/platform/host-id.ts"));
  assert.ok(usedBy("controls", "src/platform/host-id.ts").includes("D1"));
  assert.ok(
    usedBy("tests", "src/workflow/review/actor.ts").includes(
      "test/smoke-bun.test.ts"
    )
  );
  assert.ok(
    !usedBy("tests", "src/workflow/review/actor.ts").includes(
      "test/keyed-lock.test.ts"
    )
  );
  assert.ok(
    usedBy("charts", "src/workflow/review/binding.ts").includes(
      "src/statecharts/06-review-custody.mmd"
    )
  );
  assert.ok(
    !usedBy("charts", "src/workflow/review/binding.ts").includes(
      "src/statecharts/01-ship-prompt.mmd"
    )
  );
});

test("chart votes pick the majority, then the later wave, then the earlier same-wave seat", () => {
  const actor = { anchor: "closing", file: "src/workflow/review/actor.ts" };
  const bureau = { anchor: "boot", file: "src/workflow/review/bureau.ts" };
  const station = { anchor: "bootLogic", file: "src/platform/station.ts" };
  const chart = "slice.mmd";

  assert.equal(
    chartOwner(chart, [station, { ...station, anchor: "tap" }, actor]),
    "W1-b"
  );
  assert.equal(chartOwner(chart, [station, actor]), "W2-a");
  assert.equal(chartOwner(chart, [bureau, actor]), "W2-a");
  assert.equal(
    chartOwner("33-pump.mmd", [
      station,
      { ...station, anchor: "tap" },
      { anchor: "const pumpMachine =", file: "src/platform/mailroom.ts" },
    ]),
    "W1-a"
  );
  assert.throws(
    () => chartOwner("33-pump.mmd", [station]),
    /cite pumpMachine/u
  );
});

test("the Git index drives path additions, and the check rejects drift without assigning unknown paths", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "directorate-ownership-"));

  t.after(() => rmSync(cwd, { force: true, recursive: true }));

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "pipe" });

  const source = "src/seal/new module.ts";
  const unowned = "src/unknown.ts";
  const stage = (file: string) => git("add", "--", `${packageDir}/${file}`);

  git("init", "-q");
  mkdirSync(path.join(cwd, packageDir, "src/seal"), { recursive: true });
  writeFileSync(path.join(cwd, packageDir, source), "");
  writeFileSync(path.join(cwd, packageDir, unowned), "");

  const generate = () =>
    JSON.stringify(
      buildOwnership(trackedPaths(cwd), () => "", []),
      null,
      2
    );

  const before = generate();

  stage(source);
  assert.deepEqual(trackedPaths(cwd), [source]);

  const after = generate();

  checkOwnership(after, generate());
  assert.throws(() => checkOwnership(before, after), /stale or missing/u);
  stage(unowned);
  assert.throws(generate, /src\/unknown\.ts: expected one owner, found none/u);
});

test("anchor resolution uses the inventory of its own build, even with the same reader", () => {
  const chart = "src/statecharts/example.mmd";
  const source = "src/seal/target.ts";
  const duplicate = "src/seal/record.ts";

  const contents = new Map([
    [chart, "%% Source: const cited =\n"],
    [source, "export const cited = 1;\n"],
    [duplicate, "export const cited = 2;\n"],
  ]);

  const readFixture = (file: string) => contents.get(file) ?? "";

  const first = ownershipCitations(new Set([chart, source]), readFixture);

  assert.deepEqual(first("Source", chart), [
    { anchor: "const cited =", file: source },
  ]);

  const second = ownershipCitations(
    new Set([chart, source, duplicate]),
    readFixture
  );

  assert.throws(
    () => second("Source", chart),
    /must name exactly one line.*src\/seal\/record\.ts:1.*src\/seal\/target\.ts:1/u
  );
});

test("ownership reads current source for every build, retaining all repeated citations", () => {
  const chart = "src/statecharts/example.mmd";
  const src = "src/seal/target.ts";
  const second = "src/seal/diff.ts";
  const guard = "test/seal-units.test.ts";
  const anotherGuard = "test/seal-fixes.test.ts";

  const files = new Map([
    [
      chart,
      '%% Source: const uniqueAnchor =\n%% Source: const secondAnchor =\n%% Tests: test("an exact title"\n%% Tests: test("a second title"\n',
    ],
    [src, "export const uniqueAnchor = 1;\n"],
    [second, "export const secondAnchor = 2;\n"],
    [guard, 'test("an exact title", () => {});\n'],
    [anotherGuard, 'test("a second title", () => {});\n'],
  ]);

  const readFixture = (file: string) => files.get(file) ?? "";
  const inventory = [...files.keys()].toSorted();

  const generate = () => buildOwnership(inventory, readFixture, []);

  const resolved = generate();

  assert.equal(resolved.owners[chart], "W1-e");
  assert.deepEqual(resolved.chartTests[chart], [anotherGuard, guard]);
  assert.deepEqual(resolved.dependents.charts, [
    { sources: [second, src], usedBy: [chart] },
  ]);
  files.set(second, "export const uniqueAnchor = 2;\n");
  assert.throws(
    generate,
    /must name exactly one line.*src\/seal\/diff\.ts:1.*src\/seal\/target\.ts:1/u
  );
});

test("a control cannot lose its named guard file", () => {
  const d1 = controls.find(({ id }) => id === "D1");

  assert.ok(d1);
  assert.throws(
    () =>
      buildOwnership(
        tracked.filter(
          (file) => file !== "test/claims.test.ts" && !file.endsWith(".mmd")
        ),
        read,
        [d1]
      ),
    /Control D1 guard .*test\/claims\.test\.ts is not a tracked test/u
  );
});
