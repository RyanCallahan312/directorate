import assert from "node:assert/strict";

import { attachSealLogic } from "../../src/workflow/ship/effect/attached.ts";
import { attribution } from "../../src/workflow/ship/effect/attribution.ts";
import { blocked } from "../../src/workflow/ship/effect/blocked.ts";
import { checkpointed } from "../../src/workflow/ship/effect/checkpointed.ts";
import { classified } from "../../src/workflow/ship/effect/classified.ts";
import { committed } from "../../src/workflow/ship/effect/committed.ts";
import { confirmed } from "../../src/workflow/ship/effect/confirmed.ts";
import { decided } from "../../src/workflow/ship/effect/decided.ts";
import { dropped } from "../../src/workflow/ship/effect/drop.ts";
import { inquired } from "../../src/workflow/ship/effect/inquire.ts";
import { linked } from "../../src/workflow/ship/effect/linked.ts";
import { load } from "../../src/workflow/ship/effect/load.ts";
import { probed } from "../../src/workflow/ship/effect/probed.ts";
import { promoted } from "../../src/workflow/ship/effect/promoted.ts";
import { recovery } from "../../src/workflow/ship/effect/recovery.ts";
import { renderCommitted } from "../../src/workflow/ship/effect/render-committed.ts";
import { repaired } from "../../src/workflow/ship/effect/repaired.ts";
import { replanned } from "../../src/workflow/ship/effect/replanned.ts";
import { submitted } from "../../src/workflow/ship/effect/submitted.ts";
import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import {
  InvokeInputs,
  InvokeOutputs,
} from "../../src/workflow/ship/protocol.ts";
import type { MachineSchemaRoot } from "./machines.ts";

// Historical 59-root inventory, captured before any invoke output migration.
const historicalRoots = Object.freeze([
  "actions.abort.params",
  "actions.done.params",
  "actions.refuse.params",
  "actions.supersede.params",
  "actions.unrendered.params",
  "context",
  "events.COMMAND",
  "events.DELETED",
  "events.ENQUEUED",
  "events.IDLE",
  "events.MOVED",
  "events.RECONCILE",
  "events.RENDER_PLAN",
  "events.SEALED",
  "events.SETTLED",
  "events.TERMINAL",
  "events.YIELD",
  "events.cancel",
  "input",
  "internalEvents.GONE",
  "logic.attached.input",
  "logic.attribution.input",
  "logic.blocked.input",
  "logic.checkpointed.input",
  "logic.classified.input",
  "logic.committed.input",
  "logic.confirmed.input",
  "logic.decided.input",
  "logic.dropped.input",
  "logic.dropped.output",
  "logic.inquired.input",
  "logic.linked.input",
  "logic.load.input",
  "logic.load.output",
  "logic.probed.input",
  "logic.promoted.input",
  "logic.recovery.input",
  "logic.renderCommitted.input",
  "logic.repaired.input",
  "logic.replanned.input",
  "logic.submitted.input",
  "state.live.context.checking.input",
  "state.live.context.committingRender.input",
  "state.live.context.replanning.input",
  "state.live.progress.committing.input",
  "state.live.progress.linking.input",
  "state.live.progress.preemptible.attaching.input",
  "state.live.progress.preemptible.attributing.input",
  "state.live.progress.preemptible.blocking.input",
  "state.live.progress.preemptible.checkpointing.input",
  "state.live.progress.preemptible.classifying.input",
  "state.live.progress.preemptible.confirming.input",
  "state.live.progress.preemptible.deciding.input",
  "state.live.progress.preemptible.inquiring.input",
  "state.live.progress.preemptible.proving.input",
  "state.live.progress.preemptible.reconciling.input",
  "state.live.progress.preemptible.repairing.input",
  "state.live.progress.refusing.input",
  "state.live.progress.submitting.input",
]);

const newOutputs = Object.freeze([
  "attached",
  "attribution",
  "blocked",
  "checkpointed",
  "classified",
  "committed",
  "confirmed",
  "decided",
  "inquired",
  "linked",
  "probed",
  "promoted",
  "recovery",
  "renderCommitted",
  "repaired",
  "replanned",
  "submitted",
]);

const expectedActors = {
  attached: attachSealLogic,
  attribution,
  blocked,
  checkpointed,
  classified,
  committed,
  confirmed,
  decided,
  dropped,
  inquired,
  linked,
  load,
  probed,
  promoted,
  recovery,
  renderCommitted,
  repaired,
  replanned,
  submitted,
};

export const assertShipRoots = (roots: readonly MachineSchemaRoot[]) => {
  const names = [
    ...historicalRoots,
    ...newOutputs.map((key) => `logic.${key}.output`),
  ].map((name) => `ship.${name}`);

  assert.deepEqual(
    roots.map(({ name }) => name).toSorted(),
    names.toSorted(),
    "Ship schema root inventory"
  );

  const keys = Object.keys(expectedActors).toSorted();
  const actual = new Map(Object.entries(shipMachine.sources.actors ?? {}));
  assert.deepEqual([...actual.keys()].toSorted(), keys);
  assert.deepEqual(Object.keys(InvokeInputs).toSorted(), keys);
  assert.deepEqual(Object.keys(InvokeOutputs).toSorted(), keys);

  const registered = new Map(roots.map(({ name, schema }) => [name, schema]));

  for (const [key, actor] of Object.entries(expectedActors)) {
    assert.equal(actual.get(key), actor, `Ship actor ${key}`);
  }

  for (const [direction, schemas] of [
    ["input", InvokeInputs],
    ["output", InvokeOutputs],
  ] as const) {
    for (const [key, schema] of Object.entries(schemas)) {
      const name = `ship.logic.${key}.${direction}`;
      // The Standard Schema adapter copies the wrapper but retains the exact Effect AST.
      assert.equal(registered.get(name)?.ast, schema.ast, name);
    }
  }
};
