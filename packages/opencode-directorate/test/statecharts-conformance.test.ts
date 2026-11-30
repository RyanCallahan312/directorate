// The atlas and the live machines cannot drift apart silently: each live machine's state tree (the four actors, the
// Mailroom's Pump and its activation, the lease holding, and the review observer), walked with xstate/graph, names
// exactly the states the chart that draws it whole names. Every XState `createMachine` call in the plugin's source is
// one of them or the settlement machine, rebuilt per step and drawn only in part. The chart parser is tested on a
// small input first, so a pass on the atlas means something. Layout, labels, and transitions are not compared.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { setupEffect } from "@xstate/effect";
import type { CallExpression, Node } from "typescript/unstable/ast";
import {
  isCallExpression,
  isFunctionDeclaration,
  isIdentifier,
  isMethodSignatureDeclaration,
  isVariableDeclaration,
} from "typescript/unstable/ast/is";
import { API, SignatureKind } from "typescript/unstable/sync";
import type { Signature } from "typescript/unstable/sync";
import { createMachine } from "xstate";
import type { AnyStateMachine } from "xstate";
import { toDirectedGraph } from "xstate/graph";
import type { DirectedGraphNode } from "xstate/graph";

import { machines } from "./machines/fixtures.ts";

const projectConfig = fileURLToPath(
  new URL("../tsconfig.json", import.meta.url)
);

const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));
const atlas = path.join(sourceRoot, "statecharts");

/** Every state path a machine defines, dot-joined from its root's children down. */
const machineStates = (node: DirectedGraphNode): string[] =>
  node.children.flatMap((child) => [
    child.stateNode.path.join("."),
    ...machineStates(child),
  ]);

/** `path` and each of its ancestors: `a.b.c` names `a`, `a.b`, and `a.b.c`. */
const withAncestors = (statePath: string) =>
  statePath.split(".").map((_, i, parts) => parts.slice(0, i + 1).join("."));

const ALIASED = /^state "(?<label>[^"]+)" as (?<id>\w+)(?<opens> \{)?$/u;
const DECLARED = /^state (?<id>\w+)(?<opens> \{)?$/u;
const TRANSITION = /^(?<from>\S+) --> (?<to>[^\s:]+)/u;

/**
 * Every state path a Mermaid `stateDiagram-v2` names: a composite's states sit under it (`state open { … }`), a quoted
 * label is a path relative to where it is declared (`state "changing.validate" as validate`), and an id is global, as
 * in Mermaid: an alias stands for its label, and any other id for the path where it was first named, wherever either is
 * used. `[*]`, comments, and region separators name nothing.
 */
const chartStates = (source: string) => {
  const states = new Set<string>();
  const ids = new Map<string, string>();
  const open: string[] = [];

  const under = (name: string) => {
    const parent = open.at(-1);

    return parent === undefined ? name : `${parent}.${name}`;
  };

  const name = (id: string) => {
    const statePath = ids.get(id) ?? under(id);
    ids.set(id, statePath);

    for (const each of withAncestors(statePath)) {
      states.add(each);
    }

    return statePath;
  };

  for (const raw of source.split("\n")) {
    const line = raw.trim();
    const aliased = ALIASED.exec(line)?.groups;
    const declared = DECLARED.exec(line)?.groups;
    const transition = TRANSITION.exec(line)?.groups;

    if (aliased) {
      ids.set(aliased.id ?? "", under(aliased.label ?? ""));
    }

    const state = aliased ?? declared;

    if (state) {
      const statePath = name(state.id ?? "");

      if (state.opens) {
        open.push(statePath);
      }
    } else if (line === "}") {
      open.pop();
    } else if (transition) {
      for (const end of [transition.from, transition.to]) {
        if (end !== undefined && end !== "[*]") {
          name(end);
        }
      }
    }
  }

  return [...states].toSorted();
};

const readChart = (file: string) =>
  readFileSync(path.join(atlas, file), "utf-8");

const assertChartStates = (chart: string, machine: AnyStateMachine) => {
  assert.deepEqual(
    chartStates(chart),
    machineStates(toDirectedGraph(machine)).toSorted()
  );
};

test("the chart parser names nested, aliased, and dotted states", () => {
  assert.deepEqual(
    chartStates(
      [
        "stateDiagram-v2",
        "    %% Title: a chart",
        '    state "changing.validate" as validate',
        "    state live {",
        "        state progress {",
        '            state "idle" as pIdle',
        "            [*] --> pIdle",
        "            pIdle --> busy: go",
        "            state resting {",
        "                state parked",
        "            }",
        "            busy --> parked: rest",
        "        }",
        "        --",
        "        state watch {",
        "            [*] --> armed",
        "        }",
        "    }",
        "    [*] --> live",
        "    validate --> live: done",
        "    live --> gone",
      ].join("\n")
    ),
    [
      "changing",
      "changing.validate",
      "gone",
      "live",
      "live.progress",
      "live.progress.busy",
      "live.progress.idle",
      "live.progress.resting",
      "live.progress.resting.parked",
      "live.watch",
      "live.watch.armed",
    ]
  );
});

test("a whole chart must name even a nested choice before its destination, and no extra state", () => {
  const setup = setupEffect({});

  const work = setup.createStateConfig({
    initial: "route",
    states: {
      done: {},
      route: { choice: () => ({ target: "done" }), type: "choice" },
    },
  });

  const chartProbe = setup.createMachine({
    initial: "work",
    states: { work },
  });

  const whole = "stateDiagram-v2\nstate work {\n  state route\n  state done\n}";

  assertChartStates(whole, chartProbe);
  assert.throws(
    () => assertChartStates(whole.replace("  state route\n", ""), chartProbe),
    { code: "ERR_ASSERTION", message: /work\.route/u }
  );
  assert.throws(
    () => assertChartStates(`${whole}\nstate "phantom" as extra`, chartProbe),
    { code: "ERR_ASSERTION", message: /phantom/u }
  );
});

/** The one machine no chart draws whole: rebuilt from a stored run for each step (chart 04 draws it with its evidence). */
const DRAWN_IN_PART = ["settlement"];

const typeScriptFiles = (root: string) =>
  globSync(["**/*.ts", "**/*.mts", "**/*.cts", "**/*.tsx"], { cwd: root }).map(
    (file) => path.join(root, file)
  );

// Both setup() and setupEffect() expose the factory declared by XState's SetupReturn.
const XSTATE_FACTORY =
  /\/node_modules\/xstate\/dist\/declarations\/src\/(?:createMachine|setup)\.d\.ts$/iu;

const isXStateFactory = (signature: Signature | undefined) => {
  const declaration = signature?.declaration;

  if (!declaration || !XSTATE_FACTORY.test(declaration.path)) {
    return false;
  }

  const origin = declaration.resolve();
  assert.ok(origin, `TypeScript could not read ${declaration.path}`);

  return (
    (isFunctionDeclaration(origin) || isMethodSignatureDeclaration(origin)) &&
    origin.name !== undefined &&
    isIdentifier(origin.name) &&
    origin.name.text === "createMachine"
  );
};

/** Visit construction calls, regardless of where their setup or individual state configs are defined. */
const definedMachines = (fixture?: string) => {
  const api = new API({ cwd: sourceRoot });
  const names: string[] = [];

  try {
    using snapshot = api.updateSnapshot(
      fixture === undefined
        ? { openProjects: [projectConfig] }
        : { openFiles: [fixture] }
    );

    const project =
      fixture === undefined
        ? snapshot.getProject(projectConfig)
        : snapshot.getDefaultProjectForFile(fixture);

    assert.ok(
      project,
      `TypeScript project not found for ${fixture ?? projectConfig}`
    );

    const { checker, program } = project;

    // Source diagnostics already run in the package typecheck.
    if (fixture !== undefined) {
      assert.deepEqual(
        [
          ...program.getSyntacticDiagnostics(fixture),
          ...program.getSemanticDiagnostics(fixture),
        ],
        [],
        `TypeScript could not check ${fixture}`
      );
    }

    const calls: CallExpression[] = [];

    const visit = (node: Node): void => {
      if (isCallExpression(node)) {
        calls.push(node);
      }

      node.forEachChild(visit);
    };

    for (const file of fixture === undefined
      ? typeScriptFiles(sourceRoot)
      : [fixture]) {
      const parsed = program.getSourceFile(file);
      assert.ok(parsed, `TypeScript did not parse ${file}`);
      visit(parsed);
    }

    // Batch callee types and examine each distinct type's overloads once. Only
    // a possible factory needs a second round trip to resolve the actual call.
    const types = checker.getTypeAtLocation(
      calls.map(({ expression }) => expression)
    );

    const candidates = new Map<number, boolean>();

    for (const [index, call] of calls.entries()) {
      const type = types[index];
      let candidate = type === undefined ? true : candidates.get(type.id);

      if (type !== undefined && candidate === undefined) {
        candidate = checker
          .getSignaturesOfType(type, SignatureKind.Call)
          .some(isXStateFactory);
        candidates.set(type.id, candidate);
      }

      if (candidate && isXStateFactory(checker.getResolvedSignature(call))) {
        const binding = call.parent;
        assert.ok(
          binding &&
            isVariableDeclaration(binding) &&
            isIdentifier(binding.name),
          `Unlisted createMachine call without a named binding in ${call.getSourceFile().fileName}`
        );
        names.push(binding.name.text);
      }
    }
  } finally {
    api.close();
  }

  return names.toSorted();
};

test("discovery finds split setup and a pure machine but not comments or strings", () => {
  // const notAMachine = setupEffect({}).createMachine({});
  const example = "const stillNotAMachine = setupEffect({}).createMachine({});";

  const pureProbe = createMachine({
    initial: "done",
    states: { done: { description: example, type: "final" } },
  });

  assert.deepEqual(machineStates(toDirectedGraph(pureProbe)), ["done"]);
  assert.deepEqual(definedMachines(import.meta.filename), [
    "chartProbe",
    "pureProbe",
  ]);
});

const discoveryFixtures = fileURLToPath(
  new URL("architecture-fixtures", import.meta.url)
);

test("discovery finds aliased constructors in TypeScript variants, not unrelated methods", () => {
  const aliases = path.join(discoveryFixtures, "machine-aliases.mts");
  assert.ok(typeScriptFiles(discoveryFixtures).includes(aliases));
  assert.deepEqual(definedMachines(aliases), ["aliasProbe", "setupAliasProbe"]);
});

test("discovery rejects an unnamed machine returned by a factory", () => {
  const factory = path.join(discoveryFixtures, "machine-factory.cts");
  assert.ok(typeScriptFiles(discoveryFixtures).includes(factory));
  assert.throws(() => definedMachines(factory), {
    message: /Unlisted createMachine call without a named binding/u,
  });
});

test("every machine the plugin defines is drawn whole and checked here, but the settlement machine", () => {
  assert.deepEqual(
    definedMachines(),
    [...machines.map(({ exported }) => exported), ...DRAWN_IN_PART].toSorted()
  );
});

test("the atlas README draws exactly these eight machines whole", () => {
  const whole = readChart("README.md")
    .split("\n")
    .filter((row) => row.endsWith("| live machine, whole |"))
    .map((row) => row.slice(2, 4));

  assert.deepEqual(
    whole,
    machines.map(({ chart }) => chart.slice(0, 2)).toSorted()
  );
});

for (const { name, machine, chart } of machines) {
  test(`chart ${chart} names every state of the ${name} machine, and no other`, () => {
    assertChartStates(readChart(chart), machine);
  });
}
