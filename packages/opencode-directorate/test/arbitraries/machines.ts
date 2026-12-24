import assert from "node:assert/strict";

import { Schema } from "effect";
import type { AnyStateMachine, StateNode } from "xstate";

const record = Schema.Record(Schema.String, Schema.Unknown);

const reflected = Schema.Union([
  Schema.Undefined,
  Schema.declare(Schema.isSchema),
  record,
]);

const reflection = Schema.decodeUnknownSync(reflected);

const actorConfig = Schema.is(
  Schema.Struct({ config: Schema.Struct({ schemas: Schema.Unknown }) })
);

export interface MachineSchemaRoot {
  readonly name: string;
  readonly schema: Schema.Top;
}

const schemas = (
  name: string,
  value: typeof reflected.Type
): MachineSchemaRoot[] => {
  if (Schema.isSchema(value)) {
    return [{ name, schema: value }];
  }

  return Object.entries(value ?? {}).flatMap(([key, child]) =>
    schemas(`${name}.${key}`, reflection(child))
  );
};

const stateSchemas = (id: string, node: StateNode): MachineSchemaRoot[] => {
  const nodeItems =
    node.parent === undefined
      ? []
      : schemas(`${id}.state.${node.path.join(".")}`, reflection(node.schemas));

  return [
    ...nodeItems,
    ...Object.values(node.states).flatMap((child) => stateSchemas(id, child)),
  ];
};

// These actors have an output schema but no declared input.
const outputOnly = new Set([
  "activation.drain",
  "pump.attempt",
  "pump.hydrate",
  "pump.stop",
  "station.acquire",
  "station.boot",
  "observer.local",
  "observer.locate",
  "observer.remote",
]);

const noInput = new Set(["activation", "observer", "pump"]);

/** Discover the schemas the real machine and its registered actors expose. */
export const machineSchemaRoots = (machine: AnyStateMachine) => {
  const { id } = machine;
  const machineRoots = schemas(id, reflection(machine.schemas));

  assert.ok(Schema.isSchema(machine.schemas?.context), `${id}.context`);

  if (id !== "observer") {
    assert.ok(
      machineRoots.some(({ name }) => name.startsWith(`${id}.events.`)),
      `${id} must declare event schemas`
    );
  }

  if (!noInput.has(id)) {
    assert.ok(Schema.isSchema(machine.schemas?.input), `${id}.input`);
  }

  const roots = [...machineRoots, ...stateSchemas(id, machine.root)];

  for (const [name, logic] of Object.entries(machine.sources.actors ?? {})) {
    // The Effect adapter exposes its declarations on the actor logic config.
    assert.ok(
      actorConfig(logic) && Object.hasOwn(logic.config, "schemas"),
      `${id}.${name} lost its schema metadata`
    );

    const prefix = `${id}.logic.${name}`;
    const logicRoots = schemas(prefix, reflection(logic.config.schemas));

    // Station's event subscription is a callback actor with no I/O schemas.
    if (`${id}.${name}` !== "station.events") {
      assert.ok(
        logicRoots.some((root) => root.name === `${prefix}.output`),
        `${prefix}.output`
      );

      if (!outputOnly.has(`${id}.${name}`)) {
        assert.ok(
          logicRoots.some((root) => root.name === `${prefix}.input`),
          `${prefix}.input`
        );
      }
    }

    roots.push(...logicRoots);
  }

  return roots;
};
