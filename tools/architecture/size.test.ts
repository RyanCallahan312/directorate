import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  scanTree,
  withArchitectureProject,
} from "../../packages/opencode-directorate/test/architecture-graph.ts";
import { observeSize, verifyProjectSources } from "./size.ts";

test("production modules, functions, machines, and services stay within the architecture limits", () => {
  const pkg = fileURLToPath(
    new URL("../../packages/opencode-directorate", import.meta.url)
  );

  const files = scanTree(path.join(pkg, "src")).map(
    ({ path: file }) => `src/${file}`
  );

  assert.ok(files.length > 0);

  const findings = withArchitectureProject(pkg, (project) => {
    verifyProjectSources(project, pkg, files);

    return observeSize(project, pkg, files);
  });

  assert.deepEqual(
    findings.map(
      ({ column, file, gate, line, message }) =>
        `${gate} ${file}:${line}:${column}: ${message}`
    ),
    []
  );
});

const sourceDependencies = fileURLToPath(
  new URL("../../packages/opencode-directorate/node_modules", import.meta.url)
);

const fixture = () => {
  const root = mkdtempSync(path.join(tmpdir(), "directorate-size-"));
  const files: string[] = [];

  symlinkSync(sourceDependencies, path.join(root, "node_modules"), "dir");
  writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        allowImportingTsExtensions: true,
        module: "NodeNext",
        noEmit: true,
        skipLibCheck: true,
        strict: true,
        target: "ESNext",
      },
      include: ["src/**/*.ts"],
    })
  );

  const write = (file: string, text: string) => {
    const destination = path.join(root, file);

    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, `${text}\n`);
    files.push(file);
  };

  return { files, root, write };
};

const effectStatements = (count: number) =>
  Array.from({ length: count }, (_, index) => `  result += ${index};`).join(
    "\n\n"
  );

const functionWith = (count: number) =>
  `export function sized() {\n  let result = 0;\n${effectStatements(count)}\n  return result;\n}`;

const serviceMethods = (count: number) =>
  Array.from(
    { length: count },
    (_, index) => `  op${index}: () => ${index},`
  ).join("\n");

test("all production TypeScript must appear in the shared compiler inventory", (t) => {
  const { root, files, write } = fixture();

  t.after(() => rmSync(root, { force: true, recursive: true }));
  write("src/included.ts", "export const included = true;");
  write("src/excluded.mts", "export const excluded = true;");

  withArchitectureProject(root, (project) => {
    verifyProjectSources(project, root, ["src/included.ts"]);
    assert.throws(
      () => verifyProjectSources(project, root, files),
      /src\/excluded\.mts: missing from the project/u
    );
    assert.throws(
      () => verifyProjectSources(project, root, []),
      /src\/included\.ts: missing from the tree/u
    );
  });
});

test("size compares formatted line thresholds and resolved service operations, not fields", (t) => {
  const { root, files, write } = fixture();

  t.after(() => rmSync(root, { force: true, recursive: true }));
  write("src/module-under.ts", "\n".repeat(399));
  write("src/module-over.ts", "\n".repeat(400));
  write("src/function-under.ts", functionWith(56));
  write("src/function-over.ts", functionWith(57));
  write(
    "src/service.ts",
    `
import { Context, Effect, Stream } from "effect";
import type { Plugin } from "@opencode/plugin/effect";

class ClassCapabilities {
${Array.from({ length: 12 }, (_, index) => `  op${index}() { return ${index}; }`).join("\n")}
  constructor(private readonly callback = () => 0) {}
  private hidden() { return this.callback(); }
  protected restricted() { return this.#secret(); }
  #secret() { return 0; }
}
namespace ClassCapabilities {
  export const label = "capabilities";
}

const make = () => ({
${serviceMethods(11)}
  read: Effect.succeed(0),
  plainData: 17,
  nestedData: new ClassCapabilities(),
  constructorData: ClassCapabilities,
  foreignEffects: { effect: {} as Foreign.Effect, stream: {} as Foreign.Stream },
});
export class WithinCap extends Context.Service<WithinCap, ReturnType<typeof make>>()("within") {}

const wide = () => ({ nested: make(), more: () => 0 });
export class TooMany extends Context.Service<TooMany, ReturnType<typeof wide>>()("over") {}
export class Host extends Context.Service<Host, Plugin.Context>()("host") {}

type Names = ${Array.from({ length: 13 }, (_, index) => `"op${index}"`).join(" | ")};
export const Mapped = Context.Service<Record<Names, () => void>>("mapped");

export const ClassCap = Context.Service<ClassCapabilities>("class-cap");

namespace Foreign {
  export interface Effect { readonly data: string }
  export interface Stream { readonly data: string }
  export declare function Service<T>(key: string): { readonly Service: T };
}

export interface Thirteen extends ReturnType<typeof make> {
  readonly listen: Stream.Stream<number>;
}
export const Lookalike = Foreign.Service<Thirteen>("foreign");
`
  );
  write(
    "src/parenthesized.ts",
    `
import { Context } from "effect";
import type { Thirteen } from "./service.ts";

export class Parenthesized extends (Context.Service<Parenthesized, Thirteen>()("parenthesized")) {}
`
  );
  write(
    "src/default.ts",
    `
import { Service as key } from "effect/Context";
import type { Thirteen } from "./service.ts";

export default key<Thirteen>("default");
`
  );
  write(
    "src/nested.ts",
    `
import { Context, Effect } from "effect";

const make = Effect.succeed({
${serviceMethods(13)}
});
export const Nested = { key: (Context["Service"]<"nested">())("nested", { make }) };
`
  );

  withArchitectureProject(root, (project) => {
    assert.deepEqual(project.program.getSyntacticDiagnostics(), []);
    assert.deepEqual(project.program.getSemanticDiagnostics(), []);

    const findings = observeSize(project, root, files);

    assert.deepEqual(
      findings.map(({ file, gate }) => [file, gate]),
      [
        ["src/module-over.ts", "L1"],
        ["src/function-over.ts", "L2"],
        ["src/service.ts", "L4"],
        ["src/service.ts", "L4"],
        ["src/parenthesized.ts", "L4"],
        ["src/default.ts", "L4"],
        ["src/nested.ts", "L4"],
      ]
    );

    assert.match(findings[2]?.message ?? "", /^13 operations.*nested\.read/u);
    assert.match(findings[3]?.message ?? "", /^13 operations.*op9/u);
    assert.match(findings[4]?.message ?? "", /^13 operations.*listen.*read/u);
    assert.equal(findings[5]?.message, findings[4]?.message);
    assert.equal(findings[6]?.message, findings[3]?.message);
  });
});

const regionImport = 'import type { EffectSetupReturn } from "@xstate/effect";';

const writeShipRoot = (
  write: ReturnType<typeof fixture>["write"],
  slice: string
) =>
  write(
    `src/${slice}/machine/machine.ts`,
    `import { setupEffect as prepare } from "@xstate/effect";

import { progress } from "./progress.ts";
import { watch } from "./watch.ts";

const setup = prepare().extend({});
export const machine = setup.createMachine({
  initial: "live",
  states: {
    gone: { type: "final" },
    live: {
      states: { progress: progress(setup), watch: watch(setup) },
      type: "parallel",
    },
    yielded: { type: "final" },
  },
});`
  );

test("a formatted declarative region counts toward L1, but its imperative callbacks count toward L2", (t) => {
  const { root, files, write } = fixture();

  t.after(() => rmSync(root, { force: true, recursive: true }));
  write(
    "src/size/machine/progress.ts",
    `${regionImport}

export const progress = (setup: EffectSetupReturn) =>
  setup.createStateConfig({
    initial: "state0",
    states: {
${Array.from({ length: 410 }, (_, index) => `      state${index}: {},`).join("\n")}
    },
  });`
  );
  write(
    "src/size/machine/watch.ts",
    `${regionImport}

export const watch = (setup: EffectSetupReturn) =>
  setup.createStateConfig({
    initial: "armed",
    states: {
      armed: {
        entry: () => {
          let result = 0;
${Array.from({ length: 58 }, (_, index) => `          result += ${index};`).join("\n")}
          return { context: { result } };
        },
      },
    },
  });`
  );
  writeShipRoot(write, "size");

  withArchitectureProject(root, (project) => {
    assert.deepEqual(project.program.getSemanticDiagnostics(), []);
    assert.deepEqual(
      observeSize(project, root, files).map(({ file, gate, line, message }) => [
        file,
        gate,
        line,
        message,
      ]),
      [
        ["src/size/machine/progress.ts", "L1", 401, "418 lines (limit 400)"],
        [
          "src/size/machine/watch.ts",
          "L2",
          8,
          "62 nonblank function lines (limit 60)",
        ],
      ]
    );
  });
});

test("L3 accepts flat states, compound regions, and Ship's inline parallel shell", (t) => {
  const { root, files, write } = fixture();

  t.after(() => rmSync(root, { force: true, recursive: true }));
  write(
    "src/ship/machine/progress.ts",
    `${regionImport}

type Progress = {
  readonly initial: "idle";
  readonly states: { readonly done: { readonly type: "final" }; readonly idle: {} };
};

export function progress(setup: EffectSetupReturn): Progress {
  return (setup.createStateConfig({
    initial: "idle",
    states: { done: { type: "final" }, idle: {} },
  }) satisfies Progress);
}`
  );
  write(
    "src/ship/machine/watch.ts",
    `${regionImport}

export const watch = (setup: EffectSetupReturn) =>
  (setup.createStateConfig({}) satisfies {});`
  );
  writeShipRoot(write, "ship");
  write(
    "src/flat/machine/machine.ts",
    `import { createMachine } from "xstate";

export const machine = createMachine({
  initial: "ready",
  states: {
    done: { type: "final" },
    ready: { on: { FINISH: { target: "done" } } },
  },
});`
  );
  write(
    "src/compound/machine/machine.ts",
    `import { setupEffect } from "@xstate/effect";

import { progress } from "./progress.ts";

const setup = setupEffect();
export const machine = setup.createMachine({
  initial: "progress",
  states: { done: { type: "final" }, progress: progress(setup) },
});`
  );
  write(
    "src/compound/machine/progress.ts",
    `${regionImport}

export const progress = (setup: EffectSetupReturn) =>
  setup.createStateConfig({ initial: "idle", states: { idle: {} } });`
  );

  withArchitectureProject(root, (project) => {
    assert.deepEqual(project.program.getSemanticDiagnostics(), []);
    assert.deepEqual(observeSize(project, root, files), []);
  });
});

test("L3 checks parallel children inside extracted regions once, at their own file", (t) => {
  const { root, files, write } = fixture();

  t.after(() => rmSync(root, { force: true, recursive: true }));
  write(
    "src/bad/machine/progress.ts",
    `${regionImport}

import { pair, sibling } from "./pair.ts";
import { foreign } from "../foreign.ts";

export const progress = (setup: EffectSetupReturn) =>
  setup.createStateConfig({
    initial: "live",
    states: {
      live: {
        type: "parallel",
        states: {
          ...{},
          one: pair(setup),
          two: sibling(setup),
          inline: setup.createStateConfig({}),
          foreign: foreign(setup),
        },
      },
    },
  });`
  );
  write(
    "src/bad/machine/pair.ts",
    `${regionImport}

export const pair = (setup: EffectSetupReturn) => setup.createStateConfig({});
export const sibling = (setup: EffectSetupReturn) => setup.createStateConfig({});`
  );
  write(
    "src/bad/foreign.ts",
    `${regionImport}

export const foreign = (setup: EffectSetupReturn) => setup.createStateConfig({});`
  );
  write(
    "src/bad/machine/machine.ts",
    `import { progress } from "./progress.ts";
import { base, fake } from "./setup.ts";

const setup = base.extend({});
const invalid = fake.extend({});
export const machine = setup.createMachine({
  initial: "work",
  states: {
    work: progress(setup),
    repeated: progress(setup),
    compound: { initial: "active", states: { active: {} } },
  },
});`
  );
  write(
    "src/bad/machine/setup.ts",
    `import { setupEffect } from "@xstate/effect";

export const fake = { extend: (_config: {}) => ({}) };
export const base = setupEffect();`
  );
  write(
    "src/misplaced.ts",
    `
import { setupEffect } from "@xstate/effect";

export const machine = setupEffect().createMachine({});
`
  );

  withArchitectureProject(root, (project) => {
    assert.deepEqual(
      observeSize(project, root, files).map(({ file, gate, message }) => [
        file,
        gate,
        message,
      ]),
      [
        [
          "src/bad/machine/progress.ts",
          "L3",
          "list state fields explicitly; spreads or dynamic keys can hide regions",
        ],
        [
          "src/bad/machine/progress.ts",
          "L3",
          "two shares region module pair.ts",
        ],
        [
          "src/bad/machine/progress.ts",
          "L3",
          "inline must use createStateConfig from its own sibling module",
        ],
        [
          "src/bad/machine/progress.ts",
          "L3",
          "foreign must use createStateConfig from its own sibling module",
        ],
        [
          "src/bad/machine/machine.ts",
          "L3",
          "machine setup belongs beside its root in machine.ts",
        ],
        [
          "src/bad/machine/machine.ts",
          "L3",
          "move non-setup/root declarations out of machine.ts",
        ],
        [
          "src/bad/machine/machine.ts",
          "L3",
          "repeated shares region module progress.ts",
        ],
        [
          "src/bad/machine/machine.ts",
          "L3",
          "compound must use createStateConfig from its own sibling module",
        ],
        [
          "src/misplaced.ts",
          "L3",
          "machine root belongs in machine/machine.ts",
        ],
      ]
    );
  });
});
