import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import path from "node:path";

import { Schema, Effect, Path } from "effect";

import {
  changedFiles,
  controlsFallback,
  defaultRef,
  deferredCheckHints,
  deferredTests,
  needsGuiBuild,
  packageRoot,
  reachedFrom,
  selectTests,
  splitTestWrapper,
} from "./changed.ts";
import { runBunTests } from "./ci/run.ts";
import { makeScratchDir, scopedTest, writeTree } from "./effect-test.ts";
import { runSync } from "./process.ts";
import { planRun } from "./run.ts";
import { makeTestDir } from "./scratch.ts";
import {
  packageTestMembershipIssues,
  unassignedToolTests,
} from "./test-membership.ts";

const pick = (...files: string[]) => selectTests(new Set(files));
const controlReason = (file: string) => controlsFallback(new Set([file]));

const selectComplete = (...files: string[]) =>
  selectTests(new Set(files), true);

test("changed discovery and deferrals match the runner's package plan", () => {
  const full = planRun(["--all"]);
  const fallback = selectComplete("package.json").tests;

  const toolAndControlRoots = [
    "test/ci/run.test.ts",
    "test/controls/harness.test.ts",
  ];

  assert.deepEqual(
    fallback.toSorted(),
    [...full.files, ...toolAndControlRoots].toSorted()
  );
  assert.deepEqual(
    planRun(["--selected", ...full.files]).jobs.map(({ job }) => job),
    full.jobs.map(({ job }) => job)
  );

  const fastFiles = new Set(planRun([]).jobs.flatMap(({ job }) => job.files));

  const deferred = full.jobs
    .flatMap(({ job }) => job.files)
    .filter((file) => !fastFiles.has(file));

  assert.deepEqual(deferred.toSorted(), [...deferredTests.keys()].toSorted());
  assert.deepEqual(
    full.jobs
      .flatMap(({ job }) => (job.ciOnly === true ? job.files : []))
      .toSorted(),
    deferred.toSorted()
  );
  assert.deepEqual(
    pick("package.json").tests.toSorted(),
    fallback.filter((file) => !deferredTests.has(file)).toSorted()
  );
});

test("test membership covers the real CI package suites and tools jobs", () => {
  const repo = path.resolve(packageRoot, "../..");

  runSync([process.execPath, "tools/test-tools.ts", "--verify-membership"], {
    cwd: repo,
  });
});

test(
  "test membership distinguishes runtime wrapper markers from omissions and unsupported placement",
  scopedTest(function* membershipMarkers() {
    const root = yield* makeScratchDir("directorate-test-membership-", {
      realPath: true,
    });

    const paths = yield* Path.Path;
    const pkg = paths.join(root, "packages/opencode-directorate");
    const wrapper = "test/wrapper.test.ts";

    const passing =
      'import { test } from "bun:test";\ntest("leaf marker", () => {});\n';

    yield* writeTree(pkg, {
      [wrapper]: `
import { test } from "bun:test";
import "./wrapper/bare.ts";
import "./wrapper/runtime.test.js";
import type { Marker } from "./wrapper/type-only.test.ts";
import { type Marker as NamedMarker } from "./wrapper/named-type-only.test.ts";
test("wrapper marker", () => {});
export type Markers = Marker | NamedMarker;
`,
      "test/wrapper/bare.ts": passing,
      "test/wrapper/runtime.test.js": passing,
      "test/wrapper/omitted.test.ts": passing,
      "test/wrapper/type-only.test.ts": `${passing}export type Marker = string;`,
      "test/wrapper/named-type-only.test.ts": `${passing}export type Marker = string;`,
      "src/placed-here.test.ts": passing,
      "test/controls/fixtures/boundaries.test.ts": passing,
      "test/split.test.ts":
        'import "./split/first.ts";\nimport "./split/second.ts";\n',
      "test/split/first.ts": passing,
      "test/split/second.ts": passing,
    });
    yield* writeTree(root, {
      "tools/nested/omitted.test.js": passing,
    });

    const result = yield* Effect.promise(
      async () => await runBunTests([`./${wrapper}`], { cwd: pkg })
    );

    assert.equal(result.failure, undefined, result.stderr);
    assert.equal(result.passed, 3);

    const entries = {
      bun: [
        `packages/opencode-directorate/${wrapper}`,
        "packages/opencode-directorate/test/split/first.ts",
        "packages/opencode-directorate/test/split/second.ts",
      ],
      node: [],
    };

    const split = new Map([
      ["test/split.test.ts", ["test/split/first.ts", "test/split/second.ts"]],
    ]);

    const advice =
      "Add a runtime import in test/wrapper.test.ts (or its executed wrapper), or move it to a top-level test/*.test.ts suite entry in test/run.ts.";

    const expected = [
      "src/placed-here.test.ts is outside the package test tree. Move it under test/ and register it in a runnable suite or wrapper in test/run.ts.",
      `test/wrapper/named-type-only.test.ts is not executed by the package or tools test jobs. ${advice}`,
      `test/wrapper/omitted.test.ts is not executed by the package or tools test jobs. ${advice}`,
      `test/wrapper/type-only.test.ts is not executed by the package or tools test jobs. ${advice}`,
    ];

    assert.deepEqual(
      packageTestMembershipIssues(root, entries, split),
      expected
    );
    assert.deepEqual(
      packageTestMembershipIssues(
        root,
        { ...entries, bun: entries.bun.slice(0, -1) },
        split
      ),
      [
        expected[0],
        "test/split.test.ts has unexecuted split shards: test/split/second.ts. Register the missing shards in the package jobs in test/run.ts.",
        ...expected.slice(1),
      ]
    );

    assert.deepEqual(unassignedToolTests(root, entries), [
      "tools/nested/omitted.test.js",
    ]);
  })
);

test(
  "a moved port and renamed fixture fall back, and an updated alias reaches its new target",
  scopedTest(function* movedPortAndRenamedFixture() {
    const cacheDir = path.join(packageRoot, ".cache");
    mkdirSync(cacheDir, { recursive: true });

    const root = yield* makeScratchDir("directorate-alias-", {
      directory: cacheDir,
    });

    const at = (file: string) => path.join(root, file);

    const write = (file: string, text: string) => {
      writeFileSync(at(file), text);
    };

    for (const dir of ["src", "ports", "test", "test/fixtures"]) {
      mkdirSync(at(dir));
    }

    copyFileSync(new URL("changed.ts", import.meta.url), at("test/changed.ts"));
    copyFileSync(new URL("process.ts", import.meta.url), at("test/process.ts"));

    const manifest = (target: string) => {
      write(
        "package.json",
        JSON.stringify({
          imports: { "#port/*": target, "#*": "./src/*" },
        })
      );
    };

    const fixture = "test/fixtures/input.json";
    const renamedFixture = "test/fixtures/renamed.json";
    const port = "src/contract.ts";
    const movedPort = "ports/contract.ts";
    const suite = "test/consumer.test.ts";

    const input = (file: string) => {
      write(
        suite,
        `
    import { port } from "#port/contract.ts";
    export const inputs = [port, new URL("./fixtures/${path.basename(file)}", import.meta.url)];
  `
      );
    };

    const select = (...files: string[]) => {
      const result = runSync(
        [
          process.execPath,
          "-e",
          `import { selectTests } from "./test/changed.ts";
      console.log(JSON.stringify(selectTests(new Set(${JSON.stringify(files)}))));`,
        ],
        { cwd: root }
      );

      return Schema.decodeSync(
        Schema.fromJsonString(
          Schema.Struct({
            deferred: Schema.Array(Schema.String),
            reason: Schema.optional(Schema.String),
            tests: Schema.Array(Schema.String),
          })
        )
      )(result);
    };

    manifest("./src/*");
    write(port, "export const port = 1;");
    write(fixture, "{}");
    write("test/unrelated.test.ts", "export {};");
    input(fixture);
    assert.deepEqual(select(port).tests, [suite]);
    assert.deepEqual(select(fixture).tests, [suite]);

    renameSync(at(port), at(movedPort));
    renameSync(at(fixture), at(renamedFixture));
    manifest("./ports/*");
    input(renamedFixture);
    assert.deepEqual(select(movedPort, renamedFixture).tests, [suite]);
    assert.deepEqual(
      select(port, movedPort).reason,
      `deleted or missing input: ${port}`
    );
    assert.deepEqual(
      select(fixture, renamedFixture).reason,
      `deleted or missing input: ${fixture}`
    );
    assert.deepEqual(
      select("package.json").reason,
      "shared input: package.json"
    );

    manifest("./missing/*");
    assert.deepEqual(select(movedPort), {
      deferred: [],
      reason: `unresolved local import "#port/contract.ts" in ${suite}`,
      tests: [suite, "test/unrelated.test.ts"],
    });

    write("ports/contract.js", "export const port = 2;");
    write(suite, 'import "../ports/contract";');
    assert.deepEqual(select(movedPort), {
      deferred: [],
      reason: `ambiguous local import "../ports/contract" in ${suite}: ports/contract.js, ports/contract.ts`,
      tests: [suite, "test/unrelated.test.ts"],
    });
  })
);

test("an edit to a bare test leaf selects that leaf instead of its wrapper", () => {
  const leaf = "test/pure-seal/repo-path.ts";

  assert.deepEqual(pick(leaf), {
    deferred: [],
    reason: undefined,
    tests: [leaf],
  });
  assert.equal(controlReason(leaf), undefined);
  assert.deepEqual(pick(leaf, "test/pure-seal.test.ts").tests, [
    "test/pure-seal.test.ts",
  ]);
});

test("a selected plugin leaf imports the harness its wrapper loads", () => {
  const leaf = "test/plugin-core/hook-bounds.test.ts";

  assert.deepEqual(pick(leaf), {
    deferred: [],
    reason: undefined,
    tests: [leaf],
  });
  assert.ok(reachedFrom(leaf).has("test/harness.ts"));
});

test("TypeScript written into CI fixtures does not reach the product tests", () => {
  const ci = "test/ci/run.test.ts";
  const reach = reachedFrom(ci);

  assert.ok(!reach.has("test/harness.ts"));
  assert.ok(!reach.has("src/index.ts"));

  const { reason, tests } = pick("src/platform/claims/change-bulletin.ts");
  assert.equal(reason, undefined);
  assert.ok(!tests.includes(ci));
});

test("dependency scanning follows TypeScript imports and file URLs, excluding inert text", () => {
  const root = makeTestDir("directorate-reach-");

  const relative = (file: string) =>
    path.relative(packageRoot, path.join(root, file)).replaceAll("\\", "/");

  const dependencies = [
    "value.ts",
    "type.ts",
    "side-effect.ts",
    "re-export.ts",
    "export-all.ts",
    "dynamic.ts",
    "template.ts",
    "query.ts",
    "fragment.ts",
    "interpolation.ts",
    "resolved.ts",
    "payload.json",
    "payload-template.json",
  ];

  for (const file of [...dependencies, "inert.ts"]) {
    writeFileSync(path.join(root, file), "");
  }

  writeFileSync(
    path.join(root, "entry.ts"),
    [
      String.raw`import { value } /* comment */ from "./valu\u0065.ts";`,
      'import type { Type } from "./type.ts";',
      'import "./side-effect.ts";',
      'export type { ReExport } from "./re-export.ts";',
      'export * as all from "./export-all.ts";',
      'void import("./dynamic.ts");',
      "void import(`./template.ts`);",
      `void import(\`./query.ts?copy=\${copy}\`);`,
      `void import(\`./fragment.ts#\${copy}\`);`,
      `void \`ignored \${{ nested: \`\${import("./interpolation.ts")}\` }}\`;`,
      'void import.meta.resolve("./resolved.ts");',
      'void new URL("payload.json", import.meta.url);',
      "void new URL(`payload-template.json`, import.meta.url,);",
      '// import "./inert.ts";',
      '/* export * from "./inert.ts"; */',
      `void 'import("./inert.ts")';`,
      'void `new URL("./inert.ts", import.meta.url)`;',
      'void import("./inert.ts" + suffix);',
      'void object.import("./inert.ts");',
      'import "#review/window.ts";',
      'void import("#seal/seal-id.ts?copy");',
      `void import(\`#exclusions.ts\${suffix}\`);`,
    ].join("\n")
  );

  assert.deepEqual(
    reachedFrom(relative("entry.ts")),
    new Set([
      ...["entry.ts", ...dependencies].map(relative),
      ...reachedFrom("src/review/window.ts"),
      ...reachedFrom("src/seal/seal-id.ts"),
    ])
  );
});

test("only wrappers whose children import runtime test functions can split", () => {
  const root = makeTestDir("directorate-wrapper-");

  const cases = [
    {
      name: "runtime",
      source: 'import { type Options, test as check } from "bun:test";',
    },
    { name: "type-statement", source: 'import type { test } from "bun:test";' },
    { name: "type-binding", source: 'import { type test } from "bun:test";' },
    { name: "alias", source: 'import { expect as test } from "bun:test";' },
  ];

  for (const { name, source } of cases) {
    const wrapper = `${name}.test.ts`;
    const leaf = `${name}/leaf.test.ts`;

    mkdirSync(path.join(root, name));
    writeFileSync(path.join(root, leaf), source);
    writeFileSync(
      path.join(root, wrapper),
      `/* wrapper */ import "./${leaf}"\n`
    );
    assert.deepEqual(
      splitTestWrapper(
        path
          .relative(packageRoot, path.join(root, wrapper))
          .replaceAll("\\", "/")
      ),
      name === "runtime"
        ? [
            path
              .relative(packageRoot, path.join(root, leaf))
              .replaceAll("\\", "/"),
          ]
        : []
    );
  }
});

test("direct and transitive runtime consumers are selected, and controls fall back", () => {
  const cases: readonly (readonly [string, ...string[]])[] = [
    [
      "agents/directorate_seat.md",
      "test/package-contract.test.ts",
      "test/records-store/agents-access.test.ts",
      "test/plugin-review/children.test.ts",
      "test/surface.test.ts",
    ],
    ["skills/directorate-lenses/SKILL.md", "test/package-contract.test.ts"],
    [
      "test/stored/ledger.json",
      "test/contracts.test.ts",
      "test/records-store/records-fixes.test.ts",
      "test/records-store/records-journal.test.ts",
    ],
    [
      "test/stored/seal.json",
      "test/contracts.test.ts",
      "test/records-store/records-migration.test.ts",
      "test/plugin-lifecycle/plugin-root.test.ts",
    ],
    [
      "test/stored/seal.v2.json",
      "test/contracts.test.ts",
      "test/git-tools/seal-aggregate.test.ts",
      "test/records-store/records-journal.test.ts",
      "test/records-store/records-migration.test.ts",
    ],
    ["test/stored/surface.json", "test/surface.test.ts"],
    ["directorate.example.json", "test/plugin-settings.test.ts"],
    [
      "test/machines/fixtures/machine-aliases.mts",
      "test/machines-inventory.test.ts",
    ],
    [
      "test/wire/worker.ts",
      "test/wire-compatibility.test.ts",
      "test/restart-upgrade.test.ts",
    ],
    ["test/overlap/restart.ts", "test/restart-upgrade.test.ts"],
    [
      "vite.config.ts",
      "test/package-contract.test.ts",
      "test/plugin-settings.test.ts",
    ],
  ];

  for (const [file, ...expected] of cases) {
    const { reason, tests } = selectComplete(file);
    assert.equal(reason, undefined, file);

    for (const entry of expected) {
      assert.ok(
        tests.includes(entry) ||
          tests.some((testFile) => reachedFrom(testFile).has(entry)),
        `${file} did not select ${entry}`
      );
    }

    assert.match(controlReason(file) ?? "", /runtime or control input/u, file);
  }
});

test("the stuck subprocess fixture selects the worker harness without selecting restart compatibility", () => {
  const { deferred, reason, tests } = pick("test/overlap/stuck-worker.ts");

  assert.equal(reason, undefined);
  assert.ok(tests.includes("test/worker-lifecycle.test.ts"));
  assert.deepEqual(deferredCheckHints(deferred), []);
});

test("computed imports and build inputs reach their callers", () => {
  const { tests } = pick("src/platform/claims/change-bulletin.ts");
  assert.ok(tests.includes("test/pure-review/review-bulletin.ts"));

  const gui = pick("src/gui.ts");
  assert.equal(gui.reason, undefined);
  assert.ok(gui.tests.includes("test/package-contract.test.ts"));
  assert.ok(gui.tests.includes("test/plugin-settings.test.ts"));
  assert.ok(gui.deferred.includes("machine inventory"));
  assert.ok(gui.deferred.includes("codec inventory"));
  assert.ok(gui.deferred.includes("architecture graph"));
  assert.ok(gui.deferred.includes("architecture type policy"));
  const complete = selectComplete("src/gui.ts");
  assert.ok(complete.tests.includes("test/machines-inventory.test.ts"));
  assert.ok(complete.tests.includes("test/arbitraries-inventory.test.ts"));
  assert.ok(complete.tests.includes("test/architecture-graph.test.ts"));
  assert.ok(complete.tests.includes("test/architecture-policy.test.ts"));
});

test("machine and port documentation edits defer their compiler joins", () => {
  assert.deepEqual(pick("ARCHITECTURE.md").deferred, [
    "architecture type policy",
    "machine inventory",
  ]);
  assert.deepEqual(selectComplete("ARCHITECTURE.md").tests, [
    "test/architecture-policy.test.ts",
    "test/machines-inventory.test.ts",
  ]);
  assert.deepEqual(pick("src/AGENTS.md").deferred, ["machine inventory"]);
});

test("affected machine, codec, graph and compatibility checks have runnable hints", () => {
  const cases = [
    [
      "test/machines/fixtures/machine-aliases.mts",
      "test/machines-inventory.test.ts",
      "policy",
    ],
    [
      "test/arbitraries-inventory.test.ts",
      "test/arbitraries-inventory.test.ts",
      "policy",
    ],
    ["test/architecture-graph.ts", "test/architecture-graph.test.ts", "policy"],
    [
      "test/stored/ledger.json",
      "test/wire-compatibility.test.ts",
      "compatibility",
    ],
    [
      "test/overlap/restart.ts",
      "test/restart-upgrade.test.ts",
      "compatibility",
    ],
  ] as const;

  for (const [file, deferredFile, suite] of cases) {
    const { deferred, reason, tests } = pick(file);
    const complete = selectComplete(file);
    const command = `bun run --cwd packages/opencode-directorate test/run.ts --suite ${suite}`;
    const hints = deferredCheckHints(deferred);

    assert.equal(reason, undefined, file);
    assert.ok(!tests.some((testFile) => deferredTests.has(testFile)), file);
    assert.ok(complete.tests.includes(deferredFile), file);
    assert.deepEqual(deferredCheckHints(complete.deferred), [], file);
    assert.equal(hints.length, 1, file);
    assert.ok(hints[0]?.endsWith(`: ${command}`) === true, file);
    assert.ok(planRun(["--suite", suite]).files.includes(deferredFile), file);
  }

  assert.deepEqual(
    deferredCheckHints(pick("test/stored/surface.json").deferred),
    []
  );
});

test("a changed GUI bundle selects its consumers even if removed", () => {
  const file = "dist/gui/init.js";
  const { reason, tests } = pick(file);

  assert.ok(tests.includes("test/package-contract.test.ts"));
  assert.ok(tests.includes("test/plugin-settings.test.ts"));
  assert.equal(
    reason,
    existsSync(new URL(`../${file}`, import.meta.url))
      ? undefined
      : `deleted or missing input: ${file}`
  );
  assert.ok((controlReason(file) ?? "") !== "");
});

test("changed tests rebuild the GUI for its consumers and source inputs", () => {
  for (const file of [
    "test/package-contract.test.ts",
    "test/plugin-settings.test.ts",
    "src/gui.ts",
    "gui/plugin.toml",
    "src/settings/rpc.ts",
    "vite.config.ts",
    "package.json",
  ]) {
    assert.ok(needsGuiBuild(new Set([file]), pick(file).tests), file);
  }

  assert.ok(
    needsGuiBuild(new Set(["src/settings/rpc.ts"]), ["test/surface.test.ts"])
  );
  assert.ok(!needsGuiBuild(new Set(), []));
  const leaf = "test/pure-seal/repo-path.ts";
  assert.ok(!needsGuiBuild(new Set([leaf]), pick(leaf).tests));
});

test("missing, unknown, manifest, and root lockfile inputs explain the full fallback", () => {
  for (const [file, expected] of [
    ["test/stored/deleted-fixture.json", "deleted or missing input"],
    ["CHANGELOG.md", undefined],
    ["package.json", "shared input"],
    ["../../bun.lock", "shared input"],
  ] as const) {
    const { reason, tests } = pick(file);

    if (expected === undefined) {
      assert.equal(reason, undefined);
      assert.equal(controlReason(file), undefined);
      assert.deepEqual(tests, []);
      continue;
    }

    assert.equal(reason, `${expected}: ${file}`);
    assert.equal(controlReason(file), reason);
    assert.ok(tests.includes("test/pure-seal.test.ts"));
    assert.ok(tests.includes("test/package-contract.test.ts"));
    assert.ok(!tests.some((testFile) => deferredTests.has(testFile)));
    assert.equal(deferredCheckHints(pick(file).deferred).length, 2);
    assert.ok(
      selectComplete(file).tests.includes("test/restart-upgrade.test.ts")
    );
    assert.ok(tests.includes("test/ci/run.test.ts"));
  }
});

test("Git changes include committed, staged, unstaged, deleted and nonignored new paths from the integration base", () => {
  const root = makeTestDir("directorate-changed-");

  const git = (...args: string[]) =>
    runSync(["git", ...args], {
      cwd: root,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();

  git("init", "--quiet", "--initial-branch=topic");
  git("config", "user.name", "Changed Test");
  git("config", "user.email", "test@example.invalid");

  const pkg = path.join(root, "packages", "directorate");
  mkdirSync(path.join(pkg, "dist"), { recursive: true });
  writeFileSync(path.join(root, ".gitignore"), "dist/\n");
  writeFileSync(path.join(root, "bun.lock"), "base");
  writeFileSync(path.join(pkg, "deleted.ts"), "");
  writeFileSync(path.join(pkg, "staged.ts"), "base");
  git("add", ".");
  git("commit", "--quiet", "-m", "Integration");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  writeFileSync(path.join(pkg, "commit.ts"), "");
  git("add", ".");
  git("commit", "--quiet", "-m", "Topic");
  git("tag", "v0.2.2");

  writeFileSync(path.join(pkg, "staged.ts"), "staged");
  git("add", ".");

  // The index changed even though the working copy matches the merge base.
  const untracked =
    process.platform === "win32" ? "new file.ts" : "new\nfile.ts";

  writeFileSync(path.join(pkg, "staged.ts"), "base");
  writeFileSync(path.join(root, "bun.lock"), "updated");
  writeFileSync(path.join(pkg, untracked), "");
  rmSync(path.join(pkg, "deleted.ts"));

  writeFileSync(path.join(pkg, "dist", "ignored.cjs"), "");
  mkdirSync(path.join(pkg, "dist", "gui"));
  writeFileSync(path.join(pkg, "dist", "gui", "init.js"), "");
  git("add", "--force", "packages/directorate/dist/gui/init.js");

  assert.equal(defaultRef(pkg), base);
  assert.deepEqual(
    changedFiles(base, pkg),
    new Set([
      "../../bun.lock",
      "commit.ts",
      "deleted.ts",
      "dist/gui/init.js",
      untracked,
      "staged.ts",
    ])
  );

  git("remote", "add", "origin", root);
  git("update-ref", "refs/remotes/origin/topic", "HEAD");
  git("branch", "--set-upstream-to=origin/topic");
  assert.equal(defaultRef(pkg), git("rev-parse", "HEAD"));

  // The dependency graph can be reused, but reporting a removed input must
  // still consult the filesystem on each call.
  const newFile = path.join(pkg, untracked);
  const relative = path.relative(packageRoot, newFile).replaceAll("\\", "/");
  assert.equal(pick(relative).reason, `shared input: ${relative}`);
  rmSync(newFile);
  assert.equal(pick(relative).reason, `deleted or missing input: ${relative}`);
});
