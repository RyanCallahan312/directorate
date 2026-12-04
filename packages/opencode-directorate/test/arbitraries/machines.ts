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

const stateSchemas = (id: string, node: StateNode): MachineSchemaRoot[] => [
  ...(node.parent === undefined
    ? []
    : schemas(`${id}.state.${node.path.join(".")}`, reflection(node.schemas))),
  ...Object.values(node.states).flatMap((child) => stateSchemas(id, child)),
];

/** Discover the schemas the real machine and its registered actors expose. */
export const machineSchemaRoots = (machine: AnyStateMachine) => {
  const { id } = machine;

  assert.ok(Schema.isSchema(machine.schemas?.context), `${id}.context`);

  const roots = [
    ...schemas(id, reflection(machine.schemas)),
    ...stateSchemas(id, machine.root),
  ];

  for (const [name, logic] of Object.entries(machine.sources.actors ?? {})) {
    // The Effect adapter exposes its declarations on the actor logic config.
    assert.ok(
      actorConfig(logic) && Object.hasOwn(logic.config, "schemas"),
      `${id}.${name} lost its schema metadata`
    );

    roots.push(
      ...schemas(`${id}.logic.${name}`, reflection(logic.config.schemas))
    );
  }

  return roots;
};
