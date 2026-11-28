// The atlas and the live machines cannot drift apart silently: each live machine's state tree (the four actors, the
// Mailroom's Pump, and its activation), walked with xstate/graph, names exactly the states the chart that draws it whole
// names. The chart parser is tested on a small input first, so a pass on the atlas means something. Layout, labels, and
// transitions are not compared.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { toDirectedGraph } from "xstate/graph";
import type { DirectedGraphNode } from "xstate/graph";

import { activationMachine, pumpMachine } from "../src/platform/mailroom.ts";
import { stationMachine } from "../src/platform/station.ts";
import { reviewMachine } from "../src/workflow/review/actor.ts";
import { bindingMachine } from "../src/workflow/review/binding.ts";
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

test("the atlas README draws exactly these six machines whole", () => {
  const whole = readChart("README.md")
    .split("\n")
    .filter((row) => row.endsWith("| live machine, whole |"))
    .map((row) => row.slice(2, 4));

  assert.deepEqual(whole, ["06", "28", "30", "31", "33", "34"]);
});

for (const [name, machine, chart] of [
  ["Station", toDirectedGraph(stationMachine), "28-plugin-activation.mmd"],
  ["Binding", toDirectedGraph(bindingMachine), "06-review-custody.mmd"],
  ["Review", toDirectedGraph(reviewMachine), "30-review-actor.mmd"],
  ["Ship", toDirectedGraph(shipMachine), "31-ship-actor.mmd"],
  ["Pump", toDirectedGraph(pumpMachine), "33-pump.mmd"],
  ["activation", toDirectedGraph(activationMachine), "34-activation.mmd"],
] as const) {
  test(`chart ${chart} names every state of the ${name} machine, and no other`, () => {
    assert.deepEqual(
      chartStates(readChart(chart)),
      machineStates(machine).toSorted()
    );
  });
}
