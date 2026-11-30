// The atlas and the live machines cannot drift apart silently: each live machine's state tree (the four actors, the
// Mailroom's Pump and its activation, the lease holding, and the review observer), walked with xstate/graph, names
// exactly the states the chart that draws it whole names, and every `createMachine` in the plugin's source is one of
// them or the settlement machine, rebuilt per step and drawn only in part. The chart parser is tested on a small input
// first, so a pass on the atlas means something. Layout, labels, and transitions are not compared.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { toDirectedGraph } from "xstate/graph";
import type { DirectedGraphNode } from "xstate/graph";

import { activationMachine, pumpMachine } from "../src/platform/mailroom.ts";
import { stationMachine } from "../src/platform/station.ts";
import { holdingMachine } from "../src/records/lease.ts";
import { reviewMachine } from "../src/workflow/review/actor.ts";
import { bindingMachine } from "../src/workflow/review/binding.ts";
import { observerMachine } from "../src/workflow/review/bureau.ts";
import { shipMachine } from "../src/workflow/ship/actor.ts";

const atlas = fileURLToPath(new URL("../src/statecharts", import.meta.url));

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

/** Each live machine, by the name its source exports, with the chart that draws it whole. */
const machines = [
  ["stationMachine", "Station", stationMachine, "28-plugin-activation.mmd"],
  ["bindingMachine", "Binding", bindingMachine, "06-review-custody.mmd"],
  ["reviewMachine", "Review", reviewMachine, "30-review-actor.mmd"],
  ["shipMachine", "Ship", shipMachine, "31-ship-actor.mmd"],
  ["pumpMachine", "Pump", pumpMachine, "33-pump.mmd"],
  ["activationMachine", "activation", activationMachine, "34-activation.mmd"],
  ["holdingMachine", "lease holding", holdingMachine, "35-lease-holding.mmd"],
  ["observerMachine", "observer", observerMachine, "36-review-observer.mmd"],
] as const;

/** The one machine no chart draws whole: rebuilt from a stored run for each step (chart 04 draws it with its evidence). */
const DRAWN_IN_PART = ["settlement"];

const source = fileURLToPath(new URL("../src", import.meta.url));

/** The name each `createMachine` in the plugin's source is bound to, by walking every TypeScript file under `src`. */
const definedMachines = () =>
  readdirSync(source, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) =>
      [
        ...readFileSync(path.join(source, file), "utf-8").matchAll(
          /^(?:export )?const (?<name>\w+) = setupEffect\([\s\S]*?\}\)\.createMachine\(/gmu
        ),
      ].map(({ groups }) => groups?.name ?? "")
    )
    .toSorted();

test("every machine the plugin defines is drawn whole and checked here, but the settlement machine", () => {
  assert.deepEqual(
    definedMachines(),
    [...machines.map(([exported]) => exported), ...DRAWN_IN_PART].toSorted()
  );
});

test("the atlas README draws exactly these eight machines whole", () => {
  const whole = readChart("README.md")
    .split("\n")
    .filter((row) => row.endsWith("| live machine, whole |"))
    .map((row) => row.slice(2, 4));

  assert.deepEqual(
    whole,
    machines.map((machine) => machine[3].slice(0, 2)).toSorted()
  );
});

for (const [, name, machine, chart] of machines) {
  test(`chart ${chart} names every state of the ${name} machine, and no other`, () => {
    assert.deepEqual(
      chartStates(readChart(chart)),
      machineStates(toDirectedGraph(machine)).toSorted()
    );
  });
}
