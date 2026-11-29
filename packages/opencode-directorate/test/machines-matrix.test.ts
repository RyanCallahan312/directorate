// Every event a live machine can be sent is handled in every configuration the machine can be in, or the pair is one an
// explicit, reasoned rule below says cannot arrive. The configurations are enumerated from each machine's own state tree
// (every leaf of every region, crossed across parallel regions), and an event is handled when any state of the
// configuration, or an ancestor of one, has a transition for it (an empty one ignores it on purpose). A state added
// without a root event's handler fails here, instead of dropping the event silently.
import assert from "node:assert/strict";
import { test } from "node:test";

import { setupEffect } from "@xstate/effect";
import { Schema } from "effect";
import type { AnyStateMachine, StateNode } from "xstate";

import { activationMachine, pumpMachine } from "../src/platform/mailroom.ts";
import { stationMachine } from "../src/platform/station.ts";
import { holdingMachine } from "../src/records/lease.ts";
import { reviewMachine } from "../src/workflow/review/actor.ts";
import { bindingMachine } from "../src/workflow/review/binding.ts";
import { observerMachine } from "../src/workflow/review/bureau.ts";
import { shipMachine } from "../src/workflow/ship/actor.ts";

type Node = StateNode;

/** Every configuration below `node`: the nodes active together, `node` first. */
const configurations = (node: Node): Node[][] => {
  const children = Object.values(node.states).filter(
    (child) => child.type !== "history"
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

type Described = ReturnType<typeof described>;

/** A pair the machine never meets, and why: `event` arriving in a configuration `when` matches. */
interface CannotArrive {
  readonly events: readonly string[];
  readonly when: (configuration: Described) => boolean;
  readonly why: string;
}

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

/** The Pump offers a command only to an actor that is not busy (Mailroom `ask`, step 2): one that is gets it again. */
const offeredOnlyIdle = (events: readonly string[]): CannotArrive => ({
  events,
  when: ({ busy }) => busy,
  why: "the Pump offers a command only to an actor that is not busy; meeting one that is, it waits and offers again",
});

const machines: readonly (readonly [
  string,
  AnyStateMachine,
  readonly CannotArrive[],
])[] = [
  ["activation", activationMachine, []],
  ["Pump", pumpMachine, []],
  [
    "Station",
    stationMachine,
    [
      {
        events: ["SUBSCRIBED"],
        when: ({ leaves }) =>
          !leaves.includes("active.tap.subscribing.opening"),
        why: "only the `events` stream invoked in active.tap.subscribing sends it, once, as the stream's first item, which `opening` takes; outside subscribing the stream is stopped",
      },
      {
        events: ["ITEM"],
        when: ({ leaves }) => !leaves.includes("active.tap.subscribing.idle"),
        why: "only the `events` stream invoked in active.tap.subscribing sends it, and its gate lets the next item out only once the one before it settled (marking's and handling's onDone), which lands in `idle`; outside subscribing the stream is stopped",
      },
    ],
  ],
  ["lease holding", holdingMachine, []],
  [
    "Review",
    reviewMachine,
    [
      offeredOnlyIdle([
        "AUTO_REPORT",
        "REFRESH",
        "REPORT",
        "STORE_CHANGED",
        "TRANSACT",
      ]),
      {
        events: Object.keys(reviewMachine.schemas?.events ?? {}),
        when: ({ leaves }) => leaves.includes("restore"),
        why: "`restore` is eventless: its `always` leaves it in the step that enters it, so no event is processed there",
      },
    ],
  ],
  ["Binding", bindingMachine, [offeredOnlyIdle(["START"])]],
  ["Ship", shipMachine, []],
  ["observer", observerMachine, []],
];

for (const [name, machine, rules] of machines) {
  test(`every event the ${name} machine can be sent is handled in every configuration it can be in, or cannot arrive there`, () => {
    assert.deepEqual(
      unhandled(machine, rules),
      [],
      `every event the ${name} machine can be sent is handled, or exempted by a named rule, in each of its configurations`
    );
  });
}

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
