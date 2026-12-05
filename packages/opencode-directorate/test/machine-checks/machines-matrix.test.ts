import { test } from "bun:test";
// Every event a live machine can be sent is handled in every configuration the machine can be in, or the pair is one an
// explicit, reasoned rule below says cannot arrive. The configurations are enumerated from each machine's own state tree
// (every leaf of every region, crossed across parallel regions), and an event is handled when any state of the
// configuration, or an ancestor of one, has a transition for it (an empty one ignores it on purpose). A state added
// without a root event's handler fails here, instead of dropping the event silently.
import assert from "node:assert/strict";

import { setupEffect } from "@xstate/effect";
import { Schema } from "effect";
import type { AnyStateMachine, StateNode } from "xstate";

import { machines } from "../machines/fixtures.ts";
import { offeredOnlyIdle } from "../machines/rules.ts";
import type { CannotArrive } from "../machines/rules.ts";

type Node = StateNode;

/** Every configuration below `node`: the nodes active together, `node` first. */
const configurations = (node: Node): Node[][] => {
  // Choices and history resolve before another event can be processed.
  const children = Object.values(node.states).filter(
    (child) => child.type !== "history" && child.type !== "choice"
  );

  if (!children.length) {
    return [[node]];
  }

  if (node.type === "parallel") {
    let crossed: Node[][] = [[node]];

    for (const region of children.map(configurations)) {
      crossed = crossed.flatMap((before) =>
        region.map((within) => [...before, ...within])
      );
    }

    return crossed;
  }

  return children.flatMap((child) =>
    configurations(child).map((below) => [node, ...below])
  );
};

/** A configuration as its leaves' dotted paths, and whether any of its states is tagged `busy`. */
const described = (configuration: readonly Node[]) => ({
  busy: configuration.some((node) => node.tags.includes("busy")),
  leaves: configuration.flatMap((node) =>
    Object.keys(node.states).length === 0 ? [node.path.join(".")] : []
  ),
});

/** The event-and-configuration pairs no event of the machine's can reach, as `rules` exempt none of them. */
const unhandled = (
  machine: AnyStateMachine,
  rules: readonly CannotArrive[]
) => {
  const events = Object.keys(machine.schemas?.events ?? {});

  return configurations(machine.root).flatMap((configuration) => {
    // The machine has ended: a stopped actor takes no event at all.
    if (
      configuration.some(
        (node) => node.type === "final" && node.path.length === 1
      )
    ) {
      return [];
    }

    const at = described(configuration);

    return events.flatMap((event) => {
      const handled = configuration.some((node) =>
        Object.hasOwn(node.config.on ?? {}, event)
      );

      const exempt = rules.some(
        (rule) => rule.events.includes(event) && rule.when(at)
      );

      return handled || exempt ? [] : [`${event} in ${at.leaves.join(" | ")}`];
    });
  });
};

test("the matrix finds a state that forgets an event, and a rule exempts only what it names", () => {
  const probe = setupEffect({
    schemas: { events: { PING: Schema.Struct({}) } },
  }).createMachine({
    initial: "heard",
    states: { forgetful: { tags: ["busy"] }, heard: { on: { PING: {} } } },
  });

  assert.deepEqual(unhandled(probe, []), ["PING in forgetful"]);
  assert.deepEqual(unhandled(probe, [offeredOnlyIdle(["PING"])]), []);
  assert.deepEqual(unhandled(probe, [offeredOnlyIdle(["PONG"])]), [
    "PING in forgetful",
  ]);
});

test("the matrix checks crossed configurations, inherits parent handlers, and never rests in a choice", () => {
  const setup = setupEffect({
    schemas: { events: { PING: Schema.Struct({}) } },
  });

  const probe = (inheritPing: boolean) =>
    setup.createMachine({
      initial: "route",
      states: {
        live: {
          on: inheritPing ? { PING: {} } : {},
          states: {
            past: { target: ["watch.waiting", "work.idle"], type: "history" },
            watch: {
              initial: "waiting",
              states: {
                armed: { type: "final" },
                waiting: {},
              },
            },
            work: {
              initial: "idle",
              states: { idle: {}, running: {} },
            },
          },
          tags: ["busy"],
          type: "parallel",
        },
        route: {
          choice: () => ({ target: "live" }),
          type: "choice",
        },
        stopped: { type: "final" },
      },
    });

  const withoutHandler = probe(false);

  assert.deepEqual(unhandled(probe(true), []), []);
  assert.deepEqual(unhandled(withoutHandler, []), [
    "PING in live.watch.armed | live.work.idle",
    "PING in live.watch.armed | live.work.running",
    "PING in live.watch.waiting | live.work.idle",
    "PING in live.watch.waiting | live.work.running",
  ]);
  assert.deepEqual(
    unhandled(withoutHandler, [offeredOnlyIdle(["PING"])]),
    [],
    "the parent's busy tag applies to every live configuration"
  );
});

for (const { name, machine, excluded } of machines) {
  test(`every event the ${name} machine can be sent is handled in every configuration it can be in, or cannot arrive there`, () => {
    const events = machine.schemas?.events ?? {};

    for (const rule of excluded) {
      for (const event of rule.events) {
        assert.ok(
          Object.hasOwn(events, event),
          `${name} has an exclusion for undeclared event ${event}: ${rule.why}`
        );
      }
    }

    assert.deepEqual(
      unhandled(machine, excluded),
      [],
      `every event the ${name} machine can be sent is handled, or exempted by a named rule, in each of its configurations`
    );
  });
}
