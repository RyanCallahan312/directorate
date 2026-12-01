import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  globSync,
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
import { rootInputs } from "./ownership-dependencies.ts";
import { chartOwner, fileOwner } from "./ownership-rules.ts";
import type { Owner } from "./ownership-rules.ts";
import {
  buildOwnership,
  checkOwnership,
  getLiveOwnership,
  packageDir,
  root,
  trackedPaths,
} from "./ownership.ts";

const tracked = trackedPaths(root);

const read = (file: string) =>
  readFileSync(
    path.join(root, rootInputs.includes(file) ? file : `${packageDir}/${file}`),
    "utf-8"
  );

type Ownership = ReturnType<typeof buildOwnership>;

const usedBy = (
  ownership: Ownership,
  kind: keyof Ownership["dependents"],
  input: string
) =>
  ownership.dependents[kind].find(({ sources }) => sources.includes(input))
    ?.usedBy ?? [];

test("live ownership covers the Git inventory without consulting the generated manifest", () => {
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

  const live = getLiveOwnership();
  const { owners, controls: catalog, chartTests } = live;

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
  assert.ok(
    live.dependents.config.some(({ usedBy: users }) =>
      users.includes("oxlint.config.ts")
    )
  );
  assert.ok(
    usedBy(live, "tests", "src/index.ts").includes("test/smoke-bun.test.ts")
  );
  assert.ok(
    !usedBy(live, "tests", "src/index.ts").includes("test/keyed-lock.test.ts")
  );
});

test("foundation block paths have a single owner without admitting unrelated paths", () => {
  const planned = {
    "src/platform/heard.ts": "W1-b",
    "src/platform/hook.ts": "W1-c",
    "src/platform/pump/machine/machine.ts": "W1-a",
    "src/platform/reply-channel.ts": "W1-a",
    "src/workflow/review/active-seal.ts": "W2-b",
    "src/workflow/review/cancellation-latches.ts": "W2-b",
    "src/workflow/review/capture-requests.ts": "W2-b",
    "src/workflow/review/capture.ts": "W2-b",
    "src/workflow/review/door-access.ts": "W2-b",
    "src/workflow/review/door-jobs.ts": "W2-b",
    "src/workflow/review/door.ts": "W2-b",
    "src/workflow/review/effect/file.ts": "W2-b",
    "src/workflow/review/effect/foreign-recovery-lifetime.ts": "W2-b",
    "src/workflow/review/filing-channels.ts": "W2-b",
    "src/workflow/review/foreign-recovery.ts": "W2-b",
    "src/workflow/review/inner-door.ts": "W2-b",
    "src/workflow/review/lifecycle/capture.ts": "W2-a",
    "src/workflow/review/session-ports.ts": "W2-b",
    "src/workflow/review/settings-line.ts": "W2-b",
    "src/workflow/review/writer-office.ts": "W2-b",
    "src/workflow/ship/host-evidence.ts": "W2-e",
    "src/workflow/ship/invocations.ts": "W2-e",
    "src/workflow/ship/office/hooks.ts": "W2-e",
    "src/workflow/ship/office/host-events.ts": "W2-e",
    "src/workflow/ship/office/recovery.ts": "W2-e",
    "src/workflow/ship/office/writers.ts": "W2-e",
    "src/workflow/ship/outstanding-writes.ts": "W2-e",
    "src/workflow/ship/prompt.ts": "W2-e",
    "test/arbitraries.test.ts": "orchestrator",
    "test/arbitraries.ts": "orchestrator",
    "test/arbitraries/ledger.ts": "orchestrator",
    "test/architecture-semantic-capabilities.ts": "orchestrator",
    "test/architecture-semantic-fixtures.ts": "orchestrator",
    "test/architecture-semantic-flow.ts": "orchestrator",
    "test/architecture-semantic-project.ts": "orchestrator",
    "test/architecture-semantic-seal.ts": "orchestrator",
    "test/architecture-semantic-snapshots.ts": "orchestrator",
    "test/architecture-semantic-time.ts": "orchestrator",
    "test/architecture-semantic-waits.ts": "orchestrator",
    "test/architecture-semantic.test.ts": "orchestrator",
    "test/architecture-semantic.ts": "orchestrator",
    "test/blackbox/host.ts": "orchestrator",
    "test/controls/catalog/records.cts": "W1-d",
    "test/machine-protocol.test.ts": "orchestrator",
    "test/machine-protocol.ts": "orchestrator",
    "test/machine-protocol/recording.ts": "orchestrator",
    "test/machine-routing.test.ts": "orchestrator",
    "test/machine-routing.ts": "orchestrator",
    "test/machine-routing/events.ts": "orchestrator",
    "test/machines/holding.mts": "W1-d",
    "test/overlap/lease.ts": "orchestrator",
    "test/reload-overlap.test.ts": "orchestrator",
    "test/review-activation-policy.test.ts": "W2-b",
    "test/review-capture-commit.test.ts": "W2-b",
    "test/review-invoke-effects.test.ts": "W2-b",
    "test/wire/lease.test.ts": "orchestrator",
  } satisfies Record<string, Owner>;

  for (const [file, owner] of Object.entries(planned)) {
    assert.equal(fileOwner(file), owner, file);
  }

  for (const file of [
    "src/platform/unknown.ts",
    "src/workflow/review/lifecycle/unknown.ts",
    "src/workflow/review/unknown.ts",
    "src/workflow/ship/prompt-other.ts",
    "src/workflow/ship/office/unknown.ts",
    "test/architecture-semantics.ts",
    "test/architecture-semantic.ts.bak",
    "test/architecture-semantic/unknown.ts",
    "test/layout/platform.json",
    "test/machines/unknown.ts",
    "test/records-lease.test.tsx.bak",
    "test/unknown.test.cts",
    "test/unknown.test.tsx",
    "test/unknown.test.ts",
    "test/wireless/lease.test.ts",
    "other/test/harness.ts",
  ]) {
    assert.throws(() => fileOwner(file), /expected one owner, found none/u);
  }
});

test("catalog splits keep the runner shared and assign each control catalog to its lane", () => {
  const catalogs = {
    "dispatch-agents": "W1-f",
    host: "W1-c",
    mailroom: "W1-a",
    records: "W1-d",
    "review-binding": "W2-c",
    "review-bureau": "W2-b",
    "review-machine": "W2-a",
    seal: "W1-e",
    settings: "W1-g",
    "ship-machine": "W2-d",
    "ship-office": "W2-e",
    station: "W1-b",
  } satisfies Record<string, Owner>;

  for (const [file, owner] of Object.entries(catalogs)) {
    assert.equal(fileOwner(`test/controls/catalog/${file}.ts`), owner);
  }

  assert.equal(fileOwner("test/controls/catalog.ts"), "orchestrator");
  assert.equal(fileOwner("test/controls/run.ts"), "orchestrator");
  assert.throws(
    () => fileOwner("test/controls/catalog/unknown.ts"),
    /found none/u
  );
});

test("split machine specs belong to their lanes while the matrix and conformance harness reach them transitively", () => {
  const specs = [
    ["activation", "src/platform/mailroom.ts", "W1-a"],
    ["binding", "src/workflow/review/binding.ts", "W2-c"],
    ["holding", "src/records/lease.ts", "W1-d"],
    ["observer", "src/workflow/review/observer/machine/machine.ts", "W2-b"],
    ["pump", "src/platform/mailroom.ts", "W1-a"],
    ["review", "src/workflow/review/actor.ts", "W2-a"],
    ["ship", "src/workflow/ship/machine/machine.ts", "W2-d"],
    ["station", "src/platform/station.ts", "W1-b"],
  ] as const;

  const matrix = "test/machines-matrix.test.ts";
  const conformance = "test/statecharts-conformance.test.ts";
  const fixtures = "test/machines/fixtures.ts";
  const rules = "test/machines/rules.ts";
  const chart = "src/statecharts/33-pump.mmd";

  const modules = new Map<string, string>([
    [
      matrix,
      'import "./machines/fixtures.ts";\ntest("matrix witness", () => {});',
    ],
    [conformance, 'import "./machines/fixtures.ts";'],
    [fixtures, specs.map(([name]) => `import "./${name}.ts";`).join("\n")],
    [rules, ""],
    [
      chart,
      '%% Source: const pumpMachine =\n%% Tests: test("matrix witness"\n',
    ],
  ]);

  for (const [name, source] of specs) {
    modules.set(source, "");
    modules.set(
      `test/machines/${name}.ts`,
      `import "../../${source}";\nimport "./rules.ts";`
    );
  }

  modules.set("src/platform/mailroom.ts", "export const pumpMachine = {};");

  const build = (paths: readonly string[]) =>
    buildOwnership(paths, (file) => modules.get(file) ?? "", []);

  const live = build([...modules.keys()]);

  assert.deepEqual(live, build([...modules.keys()].toReversed()));
  assert.equal(live.owners[fixtures], "orchestrator");
  assert.equal(live.owners[rules], "orchestrator");
  assert.equal(live.owners[chart], "W1-a");
  assert.deepEqual(live.chartTests[chart], [matrix]);
  assert.deepEqual(usedBy(live, "charts", "src/platform/mailroom.ts"), [chart]);
  assert.deepEqual(usedBy(live, "charts", matrix), [chart]);

  for (const [name, source, owner] of specs) {
    const spec = `test/machines/${name}.ts`;
    assert.equal(live.owners[spec], owner);
    assert.deepEqual(usedBy(live, "tests", spec), [matrix, conformance]);
    assert.ok(usedBy(live, "tests", source).includes(matrix), source);
  }
});

test("package exports, Vite entry and OpenCode registration follow the tracked package wiring", () => {
  const live = getLiveOwnership();

  for (const input of [
    "src/index.ts",
    "src/tui.ts",
    "src/rpc.ts",
    "dist/gui-experimental.cjs",
  ]) {
    assert.ok(usedBy(live, "config", input).includes("package.json"), input);
  }

  const viteInputs = live.dependents.config.flatMap(
    ({ sources, usedBy: users }) =>
      users.includes("vite.config.ts") ? sources : []
  );

  assert.equal(viteInputs.length, 1);

  for (const entry of viteInputs) {
    assert.ok(usedBy(live, "config", entry).includes("package.json"));
    assert.ok(
      usedBy(live, "tests", entry).includes("test/plugin-settings.test.ts")
    );
  }

  assert.ok(usedBy(live, "config", "src/index.ts").includes("opencode.jsonc"));
  assert.ok(!usedBy(live, "config", "src/tui.ts").includes("opencode.jsonc"));

  const files = new Map([
    [
      "package.json",
      '{"exports":{".":"./src/index.ts","./gui-experimental":"./dist/gui-experimental.cjs"}}',
    ],
    [
      "opencode.jsonc",
      '{\n  "plugins": ["./packages/opencode-directorate"],\n}',
    ],
    ["vite.config.ts", 'gui({ entry: "src/tui.ts" })'],
    ["src/index.ts", ""],
    ["src/tui.ts", ""],
    ["src/gui.ts", ""],
  ]);

  const build = () =>
    buildOwnership([...files.keys()], (file) => files.get(file) ?? "", []);

  const retargeted = build();
  assert.deepEqual(usedBy(retargeted, "config", "src/tui.ts"), [
    "package.json",
    "vite.config.ts",
  ]);
  assert.deepEqual(usedBy(retargeted, "config", "src/gui.ts"), []);
  files.set("opencode.jsonc", '{\n  "plugins": ["other-package"],\n}');
  assert.deepEqual(usedBy(build(), "config", "src/index.ts"), ["package.json"]);
  files.delete("src/tui.ts");
  assert.throws(build, /vite.config.ts: src\/tui.ts is not tracked/u);
});

test("the live reverse index includes real runtime reads, subprocesses and reloads", () => {
  const live = getLiveOwnership();

  const layout = globSync("layout/**/*.json", {
    cwd: path.join(root, packageDir),
  }).toSorted();

  const architectureInputs = live.dependents.tests
    .filter(({ usedBy: users }) => users.includes("test/architecture.test.ts"))
    .flatMap(({ sources }) =>
      sources.filter((source) => source.startsWith("layout/"))
    )
    .toSorted();

  assert.ok(layout.includes("layout/root.json"));
  assert.deepEqual(architectureInputs, layout);
  assert.ok(layout.every((file) => !Object.hasOwn(live.owners, file)));

  const edges = [
    ["dist/gui-experimental.cjs", "test/plugin-settings.test.ts"],
    ["dist/gui-experimental.cjs", "test/architecture.test.ts"],
    ["vite.config.ts", "test/plugin-settings.test.ts"],
    ["directorate.example.json", "test/plugin-settings.test.ts"],
    ["ARCHITECTURE.md", "test/architecture.test.ts"],
    ["test/architecture-fixtures/noisy.mjs", "test/architecture.test.ts"],
    [
      "test/architecture-fixtures/export-collisions/platform/shared.ts",
      "test/architecture.test.ts",
    ],
    ["tsconfig.base.json", "test/architecture.test.ts"],
    ["package.json", "test/architecture.test.ts"],
    ["src/statecharts/33-pump.mmd", "test/statecharts-conformance.test.ts"],
    ["src/statecharts/33-pump.mmd", "test/statecharts-citations.test.ts"],
    ["test/machines-matrix.test.ts", "test/statecharts-citations.test.ts"],
    ["test/stored/ledger.json", "test/contracts.test.ts"],
    ["test/stored/ledger.json", "test/records-fixes.test.ts"],
    ["test/stored/ledger.json", "test/records-journal.test.ts"],
    ["test/stored/surface.json", "test/surface.test.ts"],
    ["test/stored/surface.json", "test/contracts.test.ts"],
    ["test/wire/worker.ts", "test/contracts.test.ts"],
    ["test/wire/v0.2.0-bindings.ts.txt", "test/contracts.test.ts"],
    ["test/stored/directorate.sparse.expected.json", "test/contracts.test.ts"],
    ["test/stored/epilogue.owed", "test/contracts.test.ts"],
    ["test/controls/run.ts", "test/controls/harness.test.ts"],
    ["test/controls/reporter.ts", "test/controls/harness.test.ts"],
    ["test/changed.ts", "test/controls/harness.test.ts"],
    ["test/ci/node-diagnostic.ts", "test/controls/harness.test.ts"],
    ["test/harness.test.ts", "test/ci/run.test.ts"],
    ["agents/directorate_auditor.md", "test/plugin-review-children.test.ts"],
    ["skills/directorate-lenses/SKILL.md", "test/plugin-setup.test.ts"],
    [
      "skills/directorate-lenses/references/triage.md",
      "test/plugin-setup.test.ts",
    ],
    ["test/records-lease-holder.ts", "test/records-lease.test.ts"],
    ["test/smoke-bun.ts", "test/smoke-bun.test.ts"],
    ["tools/ci-bun-test.ts", "test/smoke-bun.test.ts"],
    ["package.json", "test/smoke-bun.test.ts"],
  ] as const;

  for (const [input, dependent] of edges) {
    assert.ok(
      usedBy(live, "tests", input).includes(dependent),
      `${input} -> ${dependent}`
    );
  }

  assert.ok(
    !usedBy(live, "tests", "test/stored/surface.json").includes(
      "test/records-fixes.test.ts"
    )
  );
  assert.ok(
    !usedBy(live, "tests", "dist/gui-experimental.cjs").includes(
      "test/plugin-setup.test.ts"
    )
  );
  assert.ok(
    usedBy(
      live,
      "config",
      "test/dispatch-settlement.property.test.ts"
    ).includes("test/ci/run.ts")
  );

  for (const file of [
    "test/blackbox/oracle-child.ts",
    "test/blackbox/host.ts",
    "src/index.ts",
    "skills/directorate-lenses/SKILL.md",
  ]) {
    assert.ok(usedBy(live, "config", file).includes("tools/oracle.ts"), file);
    assert.ok(usedBy(live, "config", file).includes("test/ci/run.ts"), file);
  }
});

test("compiler guards index their source and project inputs without sharing unrelated fixtures", () => {
  const architecture = "test/architecture.test.ts";
  const semantic = "test/architecture-semantic.test.ts";
  const conformance = "test/statecharts-conformance.test.ts";

  const guards = [
    architecture,
    semantic,
    conformance,
    ...[
      "binding-provide",
      "branches",
      "completion",
      "seal",
      "ship",
      "snapshots",
    ].map((name) => `test/architecture-semantic-${name}.test.ts`),
  ].toSorted();

  const fixtures = "test/architecture-fixtures";

  const inputs = [
    ["tsconfig.json", guards],
    ["tsconfig.base.json", guards],
    ...["ts", "mts", "cts", "tsx"].map(
      (ext) => [`src/platform/hook.${ext}`, guards] as const
    ),
    ["src/seal/legacy.js", [architecture]],
    [`${fixtures}/export-collisions/index.ts`, [architecture]],
    [`${fixtures}/export-collisions/README.md`, []],
    [`${fixtures}/semantic/outside-machine.mts`, [semantic]],
    [`${fixtures}/machine-aliases.mts`, [conformance]],
    [`${fixtures}/machine-factory.cts`, [conformance]],
    [`${fixtures}/unrelated.mts`, []],
  ] as const;

  const live = buildOwnership(
    [
      ...guards,
      "test/architecture-semantic-unrelated.test.ts",
      ...inputs.map(([file]) => file),
    ],
    () => "",
    []
  );

  for (const [file, dependents] of inputs) {
    assert.deepEqual(usedBy(live, "tests", file), dependents, file);
  }
});

test("only actual imports create dependencies; an untracked import still fails", () => {
  const consumer = "test/architecture-semantic-seal.test.ts";

  const imports = [
    'import value from "./architecture-graph.ts";',
    "import './fixtures.ts';",
    'import type { Actor } from "./actors.ts";',
    'type Host = import("./harness.ts").Host;',
    'export { actor } from "./machine-routing.ts";',
    'const load = () => import("./machine-protocol.ts");',
  ];

  const virtual = [
    "const fixture = `",
    'import "./window.ts";',
    'export { helper } from "./review-support.ts";',
    'const load = () => import("./only-in-template.ts");',
    "`;",
    `const source = 'import("./only-in-string.ts")';`,
    'const pattern = /import\\("\\.\\/only-in-regex\\.ts"\\)/u;',
    '/* import("./only-in-comment.ts"); */',
  ];

  const dependencies = [
    "test/architecture-graph.ts",
    "test/fixtures.ts",
    "test/actors.ts",
    "test/harness.ts",
    "test/machine-routing.ts",
    "test/machine-protocol.ts",
  ];

  const unused = "test/review-support.ts";

  const build = (extra = "") =>
    buildOwnership(
      [consumer, unused, ...dependencies],
      (file) =>
        file === consumer ? [...imports, ...virtual, extra].join("\n") : "",
      []
    );

  const live = build();

  for (const file of dependencies) {
    assert.deepEqual(usedBy(live, "tests", file), [consumer], file);
  }

  assert.deepEqual(usedBy(live, "tests", unused), []);
  assert.throws(
    () => build('import "./window.ts";'),
    /architecture-semantic-seal\.test\.ts imports: test\/window\.ts is not tracked/u
  );
});

test("computed reloads follow the imported module, including when a control depends on it through its guard", () => {
  const guard = "test/review-bulletin.test.ts";
  const producer = "src/platform/station/claims.ts";
  const target = "src/platform/host-id.ts";

  const files = new Map([
    [
      guard,
      `const reload = (copy: string) => import(\`../${producer}?bulletin=\${copy}\`);`,
    ],
    [producer, ""],
    [target, ""],
  ]);

  const live = buildOwnership(
    [...files.keys()],
    (file) => files.get(file) ?? "",
    [
      {
        edits: [{ file: target, find: "old", replace: "new" }],
        guards: [{ file: guard, title: "bulletin reload" }],
        id: "D1",
      },
    ]
  );

  assert.deepEqual(usedBy(live, "tests", producer), [guard]);
  assert.deepEqual(usedBy(live, "controls", producer), ["D1"]);
  assert.deepEqual(live.controls.D1?.edits, [target]);
});

test("compile controls index both twins and their imports and preserve their lane", () => {
  const negative = "test/controls/fixtures/negative.ts.txt";
  const positive = "test/controls/fixtures/positive.ts.txt";
  const namedNegative = "test/controls/fixtures/ship-machine/negative.ts.txt";
  const namedPositive = "test/controls/fixtures/ship-machine/positive.ts.txt";
  const source = "src/workflow/ship/state.ts";
  const nested = "src/platform/host-id.ts";
  const compile = { code: 18_048, line: 1, negative, positive };

  const named = {
    ...compile,
    negative: namedNegative,
    positive: namedPositive,
  };

  const files = new Map([
    [negative, 'import "../../../src/workflow/ship/state.ts";'],
    [positive, 'import "../../../src/workflow/ship/state.ts";'],
    [namedNegative, ""],
    [namedPositive, ""],
    [source, 'import "../../platform/host-id.ts";'],
    [nested, ""],
  ]);

  const generate = () =>
    buildOwnership([...files.keys()], (file) => files.get(file) ?? "", [
      { compile, edits: [], guards: [], id: "A1" },
      { compile: named, id: "A2" },
    ]);

  const live = generate();

  assert.deepEqual(live.controls.A1, {
    compile,
    edits: [],
    guards: [],
    owner: "W2-d",
  });
  assert.equal(live.controls.A2?.owner, "W2-d");
  assert.equal(live.owners[namedPositive], "W2-d");

  for (const input of [positive, negative, source, nested]) {
    assert.deepEqual(usedBy(live, "controls", input), ["A1"], input);
  }

  assert.deepEqual(usedBy(live, "controls", namedNegative), ["A2"]);
  assert.deepEqual(usedBy(live, "controls", namedPositive), ["A2"]);

  files.set(positive, "");
  files.set(negative, "");
  assert.throws(generate, /A1: put compile twins in a lane/u);
  files.delete(negative);
  assert.throws(
    generate,
    /A1 compile fixture: .*negative\.ts\.txt is not tracked/u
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

test("the Git inventory and reverse index preserve equivalent TypeScript extensions as distinct paths", (t) => {
  const cwd = mkdtempSync(
    path.join(tmpdir(), "directorate-ownership-extensions-")
  );

  t.after(() => rmSync(cwd, { force: true, recursive: true }));

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "pipe" });

  const semantic = "test/architecture-semantic.test.mts";

  const files = new Map([
    [semantic, ""],
    ["tsconfig.json", "{}"],
  ]);

  const variants = ["ts", "mts", "cts", "tsx"].map(
    (ext) =>
      [`src/platform/hook.${ext}`, `test/records-lease.test.${ext}`] as const
  );

  for (const [source, dependent] of variants) {
    files.set(source, "");
    files.set(dependent, `import "../${source}";`);
  }

  git("init", "-q");

  for (const [file, text] of files) {
    const absolute = path.join(cwd, packageDir, file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, text);
  }

  git("add", "--", packageDir);

  const build = () =>
    buildOwnership(
      trackedPaths(cwd),
      (file) => readFileSync(path.join(cwd, packageDir, file), "utf-8"),
      []
    );

  const live = build();

  assert.deepEqual(trackedPaths(cwd), [...files.keys()].toSorted());
  assert.equal(live.owners[semantic], "orchestrator");
  assert.deepEqual(usedBy(live, "tests", "tsconfig.json"), [semantic]);

  for (const [source, dependent] of variants) {
    assert.equal(live.owners[source], "W1-c");
    assert.equal(live.owners[dependent], "W1-d");
    assert.deepEqual(usedBy(live, "tests", source), [semantic, dependent]);
  }

  const unowned = `${packageDir}/src/platform/unknown.mts`;
  writeFileSync(path.join(cwd, unowned), "");
  git("add", "--", unowned);
  assert.throws(
    build,
    /src\/platform\/unknown\.mts: expected one owner, found none/u
  );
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
    { sources: [second, src, anotherGuard, guard], usedBy: [chart] },
  ]);
  files.set(second, "export const uniqueAnchor = 2;\n");
  assert.throws(
    generate,
    /must name exactly one line.*src\/seal\/diff\.ts:1.*src\/seal\/target\.ts:1/u
  );
});

test("anchor-only citations reject global ambiguity including test controls", () => {
  const chart = "src/statecharts/example.mmd";
  const source = "src/seal/target.ts";
  const guard = "test/seal-units.test.ts";
  const catalog = "test/controls/catalog/station.ts";

  const files = new Map([
    [chart, '%% Source: const cited =\n%% Tests: "an exact title"\n'],
    [source, "export const cited = 1;\n"],
    [guard, 'test("an exact title", () => {});\n'],
  ]);

  const generate = () =>
    buildOwnership([...files.keys()], (file) => files.get(file) ?? "", []);

  assert.deepEqual(generate().chartTests[chart], [guard]);
  files.set(catalog, 'const another = "an exact title";\n');
  assert.throws(
    generate,
    /must name exactly one line.*test\/controls\/catalog\/station\.ts:1.*test\/seal-units\.test\.ts:1/u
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
