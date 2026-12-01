import assert from "node:assert/strict";
import { test } from "node:test";

import { sourceRoot, withFixtures } from "./architecture-semantic-fixtures.ts";
import { semanticFiles } from "./architecture-semantic-project.ts";
import { actorWaits } from "./architecture-semantic-waits.ts";

const deep = "workflow/review/service-provision-probe.ts";
const dataFirst = "workflow/review/service-provision-data-first-probe.ts";
const qualified = "workflow/review/service-provision-types-probe.ts";

const imports = `import { createEffectLogic } from "@xstate/effect";
import { Schema } from "effect";
import { NotifySealedShip as Notify } from "./binding/ports.ts";
import { Seal } from "../../seal/record.ts";
const Input = Schema.Struct({ seal: Seal });
`;

const expectedWait = [["review", "ship", "ask", "wait", false]];

// Reach the tag at the flow-depth boundary before any normal borrow.
const warm = `${"(".repeat(43)}Notify.useSync(() => flag)${")".repeat(43)}`;

const fixtures = {
  [deep]: `${imports}
export const warm = (flag: boolean) => ${warm};
export const shallow = createEffectLogic({
  effect: ({ input }) => Notify.use((send) => send(input.seal)),
  schemas: { input: Input },
});
`,
  [dataFirst]: `${imports}
import { Effect, Layer } from "effect";
export const wrapped = createEffectLogic({
  effect: ({ input }) => Effect.provide(Notify.use((send) => send(input.seal)), Layer.empty),
  schemas: { input: Input },
});
`,
  [qualified]: `import type * as Ports from "./binding/ports.ts";
export type NotifyTag = Ports.NotifySealedShip;
export type { NotifySealedShip as AnotherNotifyTag } from "./binding/ports.ts";
`,
};

const collect = () =>
  withFixtures(fixtures, (project) => {
    const files = semanticFiles(project, sourceRoot);
    const probe = files.find(({ source }) => source.fileName.endsWith(deep));
    assert.ok(probe);

    // The deep probe must run before the other fixture borrows the same tag.
    return actorWaits(
      project,
      sourceRoot,
      [probe, ...files.filter((item) => item !== probe)],
      new Set(Object.keys(fixtures))
    );
  });

let shared: ReturnType<typeof collect> | undefined;

const waitsIn = (file: string) =>
  (shared ??= collect())
    .filter(({ file: site, insideActor }) => site === file && insideActor)
    .map(({ caller, destination, operation, mode, allowed }) => [
      caller,
      destination,
      operation,
      mode,
      allowed,
    ]);

test("G5 preserves a Binding service wait through data-first Effect.provide", () => {
  assert.deepEqual(waitsIn(dataFirst), expectedWait);
});

test("G5 permits qualified Binding type references and type re-exports", () => {
  assert.deepEqual(waitsIn(qualified), []);
});

test("G5 does not let a deep Binding service read poison a later shallow wait", () => {
  assert.deepEqual(waitsIn(deep), expectedWait);
});
