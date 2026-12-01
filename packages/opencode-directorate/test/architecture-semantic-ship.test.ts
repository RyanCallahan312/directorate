import assert from "node:assert/strict";
import { test } from "node:test";

import {
  importedFrom,
  source,
  sourceRoot,
  substitute,
  withFixtures,
} from "./architecture-semantic-fixtures.ts";
import { semanticFiles } from "./architecture-semantic-project.ts";
import { actorWaits } from "./architecture-semantic-waits.ts";

const provider = "workflow/ship/effect/stamp.ts";
const attached = "workflow/ship/effect/attached.ts";
const repaired = "workflow/ship/effect/repaired.ts";
const assembly = "workflow/ship/logic.ts";
const office = "workflow/ship/office.ts";

const noop = `{
  stamped: (_seal: typeof SealIdSchema.Type, ship: ShipId) => Effect.succeed(ship),
  stampOf: (_seal: typeof SealIdSchema.Type, ship: ShipId | undefined) =>
    Effect.succeed(Option.fromUndefinedOr(ship)),
}`;

const waits = (
  overrides: Readonly<Record<string, string>>,
  ...observed: string[]
) =>
  withFixtures(overrides, (project) =>
    actorWaits(
      project,
      sourceRoot,
      semanticFiles(project, sourceRoot),
      new Set(observed)
    )
  );

test("G5 rejects an Observer waiting through the installed ShipStamp but allows detachment", () => {
  const borrower = "workflow/review/observer/ship-stamp-probe.ts";

  const probe = `import { createEffectLogic } from "@xstate/effect";
import { Effect, Layer } from "effect";
import { Mailroom } from "${importedFrom(borrower, "platform/mailroom.ts")}";
import { ShipStamp as Stamp } from "${importedFrom(borrower, provider)}";
import * as NS from "${importedFrom(borrower, provider)}";
import { InvokeInputs } from "${importedFrom(borrower, "workflow/ship/protocol.ts")}";
export const waiting = createEffectLogic({
  effect: ({ input }) => Effect.gen(function* () { // waiting
    const { stamped: ask } = yield* Stamp;
    yield* ask(input.seal, input.write.id);
  }),
  schemas: { input: InvokeInputs.attached },
});
export const detached = createEffectLogic({
  effect: ({ input }) => Effect.gen(function* () { // detached
    const room = yield* Mailroom;
    const { stamped: ask } = yield* Stamp;
    yield* room.detach(ask(input.seal, input.write.id));
  }),
  schemas: { input: InvokeInputs.attached },
});
export const viaUse = createEffectLogic({
  effect: ({ input }) => Stamp.use(({ stamped: ask }) => ask(input.seal, input.write.id)), // use
  schemas: { input: InvokeInputs.attached },
});
 export const qualified = createEffectLogic({
  effect: ({ input }) => Effect.gen(function* () { // qualified
    const { stamped: ask } = yield* NS.ShipStamp;
    yield* ask(input.seal, input.write.id);
  }),
  schemas: { input: InvokeInputs.attached },
 });
 export type StampService = NS.ShipStamp["Service"];
 export type StampTag = typeof NS.ShipStamp;
 export type { ShipStamp as StampType } from "${importedFrom(borrower, provider)}";
 export { Stamp as ReexportedStamp };
 export const mapped = createEffectLogic({
   effect: ({ input }) => Effect.gen(function* () { // useSync
     const ask = yield* Stamp.useSync(({ stamped }) => stamped);
     yield* ask(input.seal, input.write.id);
   }),
   schemas: { input: InvokeInputs.attached },
 });
 export const provided = createEffectLogic({
   effect: ({ input }) => Effect.provide(Stamp.use(({ stamped }) => stamped(input.seal, input.write.id)), Layer.empty), // provide
   schemas: { input: InvokeInputs.attached },
 });
`;

  const rows = waits({ [borrower]: probe }, borrower);

  assert.deepEqual(
    rows
      .filter(({ file, insideActor }) => file === borrower && insideActor)
      .map(({ line, caller, destination, operation, mode, allowed }) => [
        probe.split("\n")[line - 1]?.split("// ")[1],
        caller,
        destination,
        operation,
        mode,
        allowed,
      ]),
    [
      ["waiting", "observer", "review", "mutate", "wait", false],
      ["detached", "observer", "review", "mutate", "notify", true],
      ["use", "observer", "review", "mutate", "wait", false],
      ["qualified", "observer", "review", "mutate", "wait", false],
      ["useSync", "observer", "review", "mutate", "wait", false],
      ["provide", "observer", "review", "mutate", "wait", false],
    ]
  );
});

test("G5 follows the Stamp captured by the real writer registration", () => {
  const wrapped = substitute(
    source(office),
    "const office = yield* family.register({",
    "const office = yield* E.provide(family.register({"
  );

  const registered = substitute(
    wrapped,
    "    });\n\n    /** Whether an actor runs",
    "    }).pipe(E.provideService(Stamp, stampOverride)), Stamp.layer);\n\n    /** Whether an actor runs"
  );

  const rows = waits(
    {
      [office]: `import { Effect as E } from "effect";
import { ShipStamp as Stamp, stampOverride } from "./effect/stamp.ts";
${registered}`,
      [provider]: `${source(provider)}\nexport const stampOverride = ${noop};\n`,
    },
    attached,
    repaired
  );

  assert.deepEqual(
    rows.filter(({ file }) => file === attached || file === repaired),
    [],
    "the registration captures the inner no-op Stamp"
  );
});

test("G5 follows invoke-local layers in effective order and fails closed on an opaque context", () => {
  const receipt = "Effect.map((value) => ({ input, value }))";

  const replace = (step: string) => `
import { stampOverride } from "./stamp.ts";
${substitute(source(repaired), receipt, `${receipt}, ${step}`)}`;

  const common = {
    [provider]: `${source(provider)}\nexport const stampOverride = ${noop};\n`,
  };

  const disabled = waits(
    {
      ...common,
      [repaired]: `import { Layer as L } from "effect";${replace(
        "Effect.provide(L.mergeAll(ShipStamp.layer, L.succeed(ShipStamp, stampOverride)))"
      )}`,
    },
    attached,
    repaired
  );

  assert.deepEqual(
    disabled
      .filter(({ insideActor, caller }) => insideActor && caller === "ship")
      .map(({ file }) => file),
    [attached]
  );
  assert.ok(disabled.every(({ file }) => file !== repaired));

  assert.throws(
    () =>
      waits(
        {
          ...common,
          [repaired]: replace(
            "Effect.provideContext(ShipStamp.context(stampOverride))"
          ),
        },
        repaired
      ),
    /G5 cannot resolve the effective ShipStamp installation: Effect\.provideContext at workflow\/ship\/effect\/repaired\.ts:/u
  );
});

test("G5 cannot prove the real Ship callers from an unused Stamp factory", () => {
  const replaced = substitute(
    source(provider),
    "Layer.effect(ShipStamp, make)",
    `Layer.effect(ShipStamp, Effect.succeed(${noop}))`
  );

  const rows = waits({ [provider]: replaced }, attached, repaired, provider);

  assert.ok(
    rows.some(
      ({ file, caller, destination, insideActor, mode, operation }) =>
        file === provider &&
        caller === "ship" &&
        destination === "review" &&
        !insideActor &&
        mode === "wait" &&
        operation === "mutate"
    ),
    "the original factory still contains the wait"
  );
  assert.deepEqual(
    rows.filter(({ file }) => file === attached || file === repaired),
    [],
    "neither real caller waits when the installed provider is a no-op"
  );
});

test("G5 takes the last actual Stamp layer rather than the class layer", () => {
  const sourceWithOverride = `${source(provider)}
export const stampOverride = ${noop};
`;

  const shipAssembly = substitute(
    source(assembly),
    "import { ShipStamp }",
    "import { ShipStamp, stampOverride }"
  );

  for (const [entry, expected] of [
    ["ShipStamp.layer,\n  Layer.succeed(ShipStamp, stampOverride),", []],
    [
      "Layer.succeed(ShipStamp, stampOverride),\n  ShipStamp.layer,",
      [attached, repaired],
    ],
  ] as const) {
    const rows = waits(
      {
        [assembly]: substitute(shipAssembly, "ShipStamp.layer,", entry),
        [provider]: sourceWithOverride,
      },
      attached,
      repaired
    );

    assert.deepEqual(
      rows
        .filter(({ caller, insideActor }) => caller === "ship" && insideActor)
        .map(({ file }) => file)
        .toSorted(),
      expected
    );
  }
});

test("G5 fails closed when the actual ShipStamp installation cannot be resolved", () => {
  assert.throws(
    () =>
      waits({
        [office]: `import { Layer as ProbeLayer } from "effect";\n${substitute(
          source(office),
          "Effect.provide(shipCapabilities)",
          "Effect.provide(ProbeLayer.mergeAll(shipCapabilities))"
        )}`,
      }),
    /G5 requires the actual shipCapabilities variable/u
  );
  assert.throws(
    () =>
      waits({
        [assembly]: substitute(
          substitute(source(assembly), "  ShipStamp.layer,\n", ""),
          'import { ShipStamp } from "./effect/stamp.ts";\n',
          ""
        ),
      }),
    /G5 found no installed ShipStamp/u
  );
});
