import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempDisposableSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { API } from "typescript/unstable/sync";

import { decodeOxlintOutput } from "../../packages/opencode-directorate/test/ci/oxlint-output.ts";
import {
  matchingStateConfigSites,
  standaloneStateConfigSites,
  stateConfigSites,
} from "../oxlint/directorate/rules/state-config-symbol.ts";
import { observeTypedRawTime } from "./lint-gates-typed.ts";
import { observeLintGates } from "./lint-gates.ts";

test("rejects invalid source counts and diagnostic locations", () => {
  const diagnostic = {
    code: "directorate(no-comment)",
    filename: "src/a.ts",
    message: "A comment",
  };

  assert.throws(
    () => decodeOxlintOutput({ diagnostics: [], number_of_files: -1 }),
    /number_of_files/u
  );
  assert.throws(
    () => decodeOxlintOutput({ diagnostics: [], number_of_files: 1.5 }),
    /number_of_files/u
  );

  for (const labels of [
    [],
    [{ span: { column: 1, line: 0, offset: 0 } }],
    [{ span: { column: Infinity, line: 1, offset: 0 } }],
    [{ span: { column: 1, line: 1, offset: -1 } }],
  ]) {
    assert.throws(
      () =>
        decodeOxlintOutput({
          diagnostics: [{ ...diagnostic, labels }],
          number_of_files: 1,
        }),
      /labels/u
    );
  }
});

test("observes actual lint findings and clean files without changing the budget", () => {
  using fixture = mkdtempDisposableSync(
    path.join(tmpdir(), "directorate-lint-")
  );

  const project = fixture.path;
  const src = path.join(project, "packages/opencode-directorate/src");

  mkdirSync(src, { recursive: true });
  writeFileSync(path.join(project, "package.json"), '{"type":"module"}\n');
  symlinkSync(
    fileURLToPath(new URL("../../node_modules", import.meta.url)),
    path.join(project, "node_modules"),
    "dir"
  );

  writeFileSync(
    path.join(src, "clean.ts"),
    'export const text = "oxlint-disable does not make this a comment";\n'
  );
  writeFileSync(
    path.join(src, "mixed.ts"),
    [
      "// Move meaning out of this comment.",
      'export const policy = () => ({ target: "#observer.open" });',
      "export const WATCH_MS = 30_000;",
      "export const pending = new Map<RequestId, Envelope>();",
    ].join("\n")
  );

  for (const extension of ["cts", "mts", "tsx"]) {
    writeFileSync(
      path.join(src, `other.${extension}`),
      extension === "tsx"
        ? "// JSX comment fixture.\nexport const view = <main />;\n"
        : "// TypeScript module comment fixture.\nexport {};\n"
    );
  }

  const [clean, mixed, ...other] = observeLintGates(project);

  assert.equal(clean?.file, "src/clean.ts");
  assert.deepEqual(clean?.counts, { G1: 0, G2: 0, G6: 0, G7: 0 });
  assert.equal(mixed?.file, "src/mixed.ts");
  assert.deepEqual(mixed?.counts, { G1: 1, G2: 1, G6: 1, G7: 1 });
  assert.deepEqual(
    mixed?.findings.map(({ gate, line }) => [gate, line]),
    [
      ["G1", 1],
      ["G2", 2],
      ["G7", 3],
      ["G6", 4],
    ]
  );

  assert.deepEqual(
    other.map(({ file, counts }) => [file, counts.G1]),
    [
      ["src/other.cts", 1],
      ["src/other.mts", 1],
      ["src/other.tsx", 1],
    ]
  );

  const config = path.join(project, "tsconfig.json");

  writeFileSync(
    config,
    JSON.stringify({
      compilerOptions: { module: "nodenext", strict: true },
      include: ["packages/opencode-directorate/src/typed*.ts"],
    })
  );
  writeFileSync(
    path.join(src, "typed-types.ts"),
    "export type Millis = number; export type Epoch = number & { readonly epoch: unique symbol };"
  );
  writeFileSync(
    path.join(src, "typed.ts"),
    [
      'import type { Epoch, Millis } from "./typed-types.js";',
      "export const external = (until: Millis, validAt: Epoch) => until;",
      "export const contextual: (value: number | undefined) => void = (now) => {};",
      "export const record: (time: { startedAt: number; wokeAt: Epoch }) => void = ({ startedAt: start, wokeAt }) => {};",
      'export const prefix = "🐴"; export const duplicate = (deadline: number) => deadline;',
      "export const inferred = (at: number, timeoutMs = Date.now()) => at + timeoutMs;",
      "type DurationInput = number | readonly [number, number] | string; export const bounded = (deadline: DurationInput) => deadline;",
    ].join("\n")
  );
  symlinkSync(
    fileURLToPath(
      new URL(
        "../../packages/opencode-directorate/node_modules",
        import.meta.url
      )
    ),
    path.join(src, "../node_modules"),
    "dir"
  );
  const routes = path.join(src, "typed-routes.ts");

  writeFileSync(
    routes,
    [
      'import { createMachine as make, setup } from "xstate";',
      'type Next = "resting" | "working";',
      'const resume = { target: "resting" } as const;',
      'const retry = { target: "resting" } as const;',
      "const select = (target: Next) => ({ target });",
      'const draft = { target: "branch" };',
      "const describe = () => draft;",
      'export const machine = setup({}).createMachine({ initial: "resting", states: { resting: { on: { RESUME: resume, NEXT: () => retry, WORK: () => select("working") } }, working: {} } });',
      'export const inline = make({ context: () => describe(), initial: "resting", states: { resting: { on: { WORK: () => ({ target: "working" }) } }, working: {} } });',
    ].join("\n")
  );

  const regionFixtures = {
    "typed-fake.ts": `import type { ShipSetup as RealSetup } from "./typed-kit.js";
const local = <const T>(_path: string, config: T) => config;
const localSetup = { createStateConfig: local };
export type ShipSetup = typeof localSetup;
export const sameAlias = (setup: ShipSetup) => setup.createStateConfig("live.progress", { always: { target: "#ship.loading" } });
interface Lookalike { createStateConfig: RealSetup["createStateConfig"] }
export const sameSignature = (setup: Lookalike) => setup.createStateConfig("live.progress", { initial: "restore", states: { restore: { always: { target: "loading", reenter: true } }, loading: {} } });
`,
    "typed-kit.ts": `import { setupEffect } from "@xstate/effect";
const setup = setupEffect({ states: { live: { states: { progress: { states: { restore: {}, loading: {} } } } } } });
export type ShipSetup = typeof setup;
`,
    "typed-pilot.ts": `import type { ShipSetup } from "./typed-kit.js";
export const prefix = "🐴"; export const progressRegion = (setup: ShipSetup) => setup.createStateConfig("live.progress", { initial: "restore", states: { restore: { always: { target: "loading", reenter: true } }, loading: {} } });
const outside = () => ({ target: "loading" } as const);
export const outsideRegion = (setup: ShipSetup) => setup.createStateConfig("live.progress", { initial: "restore", states: { restore: { always: outside }, loading: {} } });
`,
  };

  for (const [file, text] of Object.entries(regionFixtures)) {
    writeFileSync(path.join(src, file), text);
  }

  const syntax = observeLintGates(project);
  const compiler = new API({ cwd: project });
  const region = path.join(src, "typed-pilot.ts");
  const realRegion = regionFixtures["typed-pilot.ts"];
  const unsavedRegion = realRegion.replace("typed-kit.js", "typed-fak.js");

  try {
    using snapshot = compiler.updateSnapshot({ openProjects: [config] });

    const tsProject = snapshot.getProject(config);

    assert.ok(tsProject);
    const { program } = tsProject;

    for (const file of Object.keys(regionFixtures)) {
      const absolute = path.join(src, file);

      assert.deepEqual(program.getSyntacticDiagnostics(absolute), [], file);
      assert.deepEqual(program.getSemanticDiagnostics(absolute), [], file);
    }

    const [proven] = Object.values(stateConfigSites(tsProject, [region]));

    assert.ok(proven);
    assert.equal(matchingStateConfigSites(proven, realRegion)?.length, 2);
    assert.equal(matchingStateConfigSites(proven, unsavedRegion), undefined);
    assert.equal(
      matchingStateConfigSites({ ...proven, sites: [0, -1] }, realRegion),
      undefined
    );

    assert.deepEqual(observeLintGates(project, tsProject), syntax);
    assert.deepEqual(
      syntax
        .filter(({ file }) =>
          ["src/typed-fake.ts", "src/typed-pilot.ts"].includes(file)
        )
        .flatMap(({ file, findings }) =>
          findings.map(({ gate, line }) => [file, gate, line])
        ),
      [
        ["src/typed-fake.ts", "G2", 5],
        ["src/typed-fake.ts", "G2", 7],
        ["src/typed-pilot.ts", "G2", 3],
      ]
    );

    assert.ok(program.getSourceFile(routes));
    assert.deepEqual(program.getSyntacticDiagnostics(routes), []);
    assert.deepEqual(program.getSemanticDiagnostics(routes), []);
    assert.deepEqual(
      syntax
        .find(({ file }) => file === "src/typed-routes.ts")
        ?.findings.map(({ gate, line }) => [gate, line]),
      [
        ["G2", 3],
        ["G2", 4],
        ["G2", 5],
      ]
    );

    const typed = observeTypedRawTime(tsProject, syntax, project);
    const sample = typed.find((row) => row.file === "src/typed.ts");

    assert.ok(sample);
    assert.equal(sample.counts.G7, 5);
    assert.deepEqual(
      sample.findings.map(({ line }) => line),
      [2, 3, 4, 5, 6]
    );
    assert.deepEqual(observeTypedRawTime(tsProject, typed, project), typed);
  } finally {
    compiler.close();
  }

  assert.equal(unsavedRegion.length, realRegion.length);
  assert.notEqual(unsavedRegion, realRegion);
  assert.equal(standaloneStateConfigSites(src, realRegion), undefined);
  assert.equal(standaloneStateConfigSites(region, realRegion)?.length, 2);
  assert.equal(standaloneStateConfigSites(region, unsavedRegion), undefined);
  writeFileSync(
    path.join(src, "typed-kit.ts"),
    "const setup = { createStateConfig: <const T>(_path: string, config: T) => config }; export type ShipSetup = typeof setup;"
  );
  assert.equal(standaloneStateConfigSites(region, realRegion), undefined);

  writeFileSync(
    path.join(src, "suppressed.ts"),
    "/* oxlint-disable directorate/no-comment */\n"
  );
  assert.throws(
    () => observeLintGates(project),
    /remove the inline lint suppression/u
  );
});
