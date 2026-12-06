import { test } from "bun:test";
import assert from "node:assert/strict";
import path from "node:path";

import { withFixtures } from "./arbitraries/source-fixtures.ts";
import {
  boundaryViolations,
  eagerCycles,
  resolvedEdges,
} from "./architecture-graph.ts";
import { withTypeScriptProject } from "./typescript-project.ts";

const packageRoot = path.resolve(import.meta.dirname, "..");
const sourceRoot = path.join(packageRoot, "src");

test("resolved source graph has no eager cycles or subdomain boundary violations", async () => {
  await withTypeScriptProject(packageRoot, async (project) => {
    const edges = await resolvedEdges(project, sourceRoot);
    assert.ok(edges.length > 0, "The source graph must not be empty");
    assert.deepEqual([...eagerCycles(edges), ...boundaryViolations(edges)], []);
  });
});

test("the graph reports the shortest eager cycle, including preserved inline type imports", async () => {
  await withFixtures(
    {
      "cycle-a.ts": `
      import { type B } from "./cycle-b.ts";
      import "./cycle-c.ts";
      export type A = B;
    `,
      "cycle-b.ts":
        'export { type A } from "./cycle-a.ts"; export type B = string;',
      "cycle-c.ts": 'import "./cycle-b.ts";',
      "ambient.d.ts": 'import "./cycle-a.ts"; export type Ambient = string;',
      "lazy.ts": 'export const load = () => import("./cycle-a.ts");',
      "type-query.ts": 'export type Query = import("./cycle-a.ts").A;',
    },
    async (project) => {
      const edges = await resolvedEdges(project, sourceRoot);
      assert.deepEqual(
        edges.toSorted(
          (left, right) =>
            left.from.localeCompare(right.from) ||
            left.to.localeCompare(right.to)
        ),
        [
          { from: "ambient.d.ts", kind: "type", to: "cycle-a.ts" },
          { from: "cycle-a.ts", kind: "eager", to: "cycle-b.ts" },
          { from: "cycle-a.ts", kind: "eager", to: "cycle-c.ts" },
          { from: "cycle-b.ts", kind: "eager", to: "cycle-a.ts" },
          { from: "cycle-c.ts", kind: "eager", to: "cycle-b.ts" },
          { from: "lazy.ts", kind: "lazy", to: "cycle-a.ts" },
          { from: "type-query.ts", kind: "type", to: "cycle-a.ts" },
        ]
      );
      assert.deepEqual(eagerCycles(edges), [
        "Eager module cycle: cycle-a.ts -> cycle-b.ts -> cycle-a.ts",
      ]);
    }
  );
});

test("the graph rejects a type-only back edge into a registered facade", async () => {
  await withFixtures(
    {
      "platform/mailroom.ts": `
      import { make } from "#platform/mailroom/owned.ts";
      export type Runtime = string;
      export { make };
    `,
      "platform/mailroom/owned.ts": `
      import type { Runtime } from "#platform/mailroom.ts";
      export const make = (value: Runtime) => value;
    `,
    },
    async (project) => {
      const edges = await resolvedEdges(project, sourceRoot);
      assert.deepEqual(eagerCycles(edges), []);
      assert.deepEqual(boundaryViolations(edges), [
        "Facade back-edge (type): platform/mailroom/owned.ts -> platform/mailroom.ts",
      ]);
    }
  );
});

test("platform siblings can use shared seams but cannot import private implementations", async () => {
  await withFixtures(
    {
      "platform/station/owned.ts": `
      import type { Adapter } from "#platform/host/adapter.ts";
      import { shared } from "#platform/host/records.ts";
      export const read = (adapter: Adapter) => shared + adapter.name;
    `,
      "platform/host/adapter.ts": "export interface Adapter { name: string }",
      "platform/host/records.ts": 'export const shared = "shared";',
    },
    async (project) => {
      assert.deepEqual(
        boundaryViolations(await resolvedEdges(project, sourceRoot)),
        [
          "Private platform module (type): platform/station/owned.ts -> platform/host/adapter.ts",
        ]
      );
    }
  );
});
