import { test } from "bun:test";
import assert from "node:assert/strict";
import path from "node:path";

import { Schema } from "effect";
import type { Node } from "tsrs/ast";
import {
  isCallExpression,
  isFunctionLikeDeclaration,
  isIdentifier,
  isPropertyAccessExpression,
  isVariableDeclaration,
} from "tsrs/ast/is";
import type { Project } from "tsrs/async";

import { locationOf, semanticFiles } from "./arbitraries/project-sources.ts";
import { withFixtures } from "./arbitraries/source-fixtures.ts";
import {
  externalEntryFiles,
  sliceEntryExports,
  unusedSliceEntryReExports,
} from "./architecture-graph.ts";
import {
  brandViolation,
  dataBrandViolations,
  exportedValueType,
  machineContexts,
  namedBrand,
  persistedSurfaces,
  portBrandViolations,
  readonlyViolations,
} from "./boundary-types.ts";
import { clientSignatureViolations } from "./client-signatures.ts";
import {
  isEffectApi,
  layerOutputViolations,
  portViolations,
  resolvePort,
  resolvedCalls,
  upwardPorts,
} from "./port-policy.ts";
import { memberType, unalias } from "./resolved-types.ts";
import { withTypeScriptProject } from "./typescript-project.ts";

const packageRoot = path.resolve(import.meta.dirname, "..");
const sourceRoot = path.join(packageRoot, "src");

const inMailroomClose = (node: Node) => {
  // Only the activation close drains after its caller's wait expires.
  let { parent } = node;

  while (parent !== undefined) {
    if (isFunctionLikeDeclaration(parent)) {
      const call = parent.parent;
      const binding = call.parent;

      return (
        isCallExpression(call) &&
        isVariableDeclaration(binding) &&
        isIdentifier(binding.name) &&
        binding.name.text === "closeActivation"
      );
    }

    ({ parent } = parent);
  }

  return false;
};

const lifetimeGuidance = {
  forkDetach: "Use activation-owned Mailroom work.",
  sleep: "Use an actor delay or a deadline on the call.",
} as const;

const lifetimeViolations = async (project: Project) => {
  const sources = await semanticFiles(project, sourceRoot);

  const references = sources
    .flatMap(({ nodes }) => nodes.filter(isCallExpression))
    // A combinator passed to pipe is a reference, not a direct call.
    .flatMap((call) => [call.expression, ...call.arguments])
    .filter((node) => isIdentifier(node) || isPropertyAccessExpression(node));

  const { checker } = project;
  const symbols = await checker.getSymbolAtLocation(references);

  const violations = await Promise.all(
    references.map(
      async (
        node,
        index
      ): Promise<
        | {
            readonly column: number;
            readonly file: string;
            readonly line: number;
            readonly api: "forkDetach" | "sleep";
            readonly reference: string;
          }
        | undefined
      > => {
        const symbol = symbols[index];

        if (symbol === undefined) {
          return undefined;
        }

        const api = await unalias(checker, symbol);
        const { name } = api;

        if (
          (name !== "sleep" && name !== "forkDetach") ||
          !isEffectApi(api, "Effect", [name])
        ) {
          return undefined;
        }

        const location = locationOf(sourceRoot, node);

        if (
          name !== "forkDetach" ||
          location.file !== "platform/mailroom.ts" ||
          !inMailroomClose(node)
        ) {
          return { ...location, api: name, reference: node.getText() } as const;
        }

        return undefined;
      }
    )
  );

  return violations.filter((violation) => violation !== undefined);
};

test("production waits and background fibers use their documented lifetime boundaries", async () => {
  await withTypeScriptProject(packageRoot, async (project) => {
    const violations = await lifetimeViolations(project);

    assert.deepEqual(
      violations.map(
        ({ api, column, file, line }) =>
          `src/${file}:${line}:${column} uses Effect.${api}. ${lifetimeGuidance[api]}`
      ),
      []
    );
  });
});

test("lifetime policy resolves real Effect references in source and allows the Mailroom close", async () => {
  await withFixtures(
    {
      // The lease heartbeat used a sleep before moving to an actor delay (c5551706).
      "records/lease/wait-fixture.ts": `
        import { Effect } from "effect";
        export const beat = Effect.sleep(15_000).pipe(Effect.andThen(Effect.void));
      `,
      // The Station's stand-down used this detached pipe combinator (faa38ea6).
      "platform/station/detach-fixture.ts": `
        import { Effect } from "effect";
        import { forkDetach as daemon } from "effect/Effect";
        export const standDown = Effect.void.pipe(Effect.uninterruptible, daemon);
      `,
      "platform/mailroom.ts": `
        import { Effect } from "effect";
        import { forkDetach as closeFork } from "effect/Effect";
        export const closeActivation = Effect.fnUntraced(function* close() {
          yield* Effect.void.pipe(closeFork);
        });
        export const unrelated = Effect.forkDetach(Effect.void);
      `,
      "lifetime-allowed.ts": `
        import { Effect } from "effect";
        const local = { sleep: () => 0, forkDetach: (effect: number) => effect };
        declare const mailroom: { detach: typeof Effect.forkChild };
        export const deadline = Effect.void.pipe(Effect.timeoutOption(15_000));
        export const owned = mailroom.detach(Effect.void);
        export const similarlyNamed = local.forkDetach(local.sleep());
      `,
      "../test/lifetime-fixture.ts": `
        import { Effect } from "effect";
        export const testing = Effect.forkDetach(Effect.sleep(1));
      `,
    },
    async (project) => {
      const violations = await lifetimeViolations(project);

      assert.deepEqual(
        violations
          .map(({ api, file, reference }) => `${file}: ${reference} (${api})`)
          .toSorted(),
        [
          "platform/mailroom.ts: Effect.forkDetach (forkDetach)",
          "platform/station/detach-fixture.ts: daemon (forkDetach)",
          "records/lease/wait-fixture.ts: Effect.sleep (sleep)",
        ]
      );
    }
  );
});

test("slice entry re-exports have production consumers", async () => {
  const manifest = Schema.decodeSync(
    Schema.fromJsonString(Schema.Struct({ exports: Schema.Json }))
  )(await Bun.file(path.join(packageRoot, "package.json")).text());

  const { exports } = manifest;

  await withTypeScriptProject(packageRoot, async (project) => {
    assert.deepEqual(
      unusedSliceEntryReExports(
        await sliceEntryExports(
          project,
          packageRoot,
          externalEntryFiles(exports)
        )
      ),
      []
    );
  });
});

test("slice entry policy rejects unused re-exports even with related production and test imports", async () => {
  await withFixtures(
    {
      "fixture/fixture.ts":
        'export { live as publicValue, unused } from "./owner.ts"; export type { Shape, Extra } from "./owner.ts";',
      "fixture/owner.ts":
        "export const live = 1; export const unused = 2; export type Shape = number; export type Extra = number;",
      "fixture-consumer.ts":
        'import { publicValue as value, type Shape } from "./fixture/fixture.ts"; export const used: Shape = value;',
      "../test/slice-entry-fixture.ts":
        'export { unused } from "../src/fixture/fixture.ts";',
    },
    async (project) => {
      assert.deepEqual(
        unusedSliceEntryReExports(
          await sliceEntryExports(project, packageRoot, externalEntryFiles({}))
        ),
        [
          "src/fixture/fixture.ts:Extra has no production consumers",
          "src/fixture/fixture.ts:unused has no production consumers (test-only: test/slice-entry-fixture.ts)",
        ]
      );
    }
  );
});

test("documented port owners and providers match the compiler policy", async () => {
  const architecture = await Bun.file(
    path.join(packageRoot, "ARCHITECTURE.md")
  ).text();

  const policy = architecture
    .split("\n### Ports point up\n")[1]
    ?.split("\n## ")[0];

  assert.ok(
    policy !== undefined && policy !== "",
    "Missing port map in ARCHITECTURE.md"
  );

  const documented = policy
    .matchAll(
      /^\| `(?<name>[^`]+)` \| `(?<consumer>[^`]+)` \| `(?<provider>[^`]+)` \|/gmu
    )
    .map(([, name, consumer, provider]) => ({ consumer, name, provider }))
    .toArray()
    .toSorted((left, right) =>
      (left.name ?? "").localeCompare(right.name ?? "")
    );

  const checked = upwardPorts
    .map(({ consumer, name, provider }) => ({ consumer, name, provider }))
    .toSorted((left, right) => left.name.localeCompare(right.name));

  assert.deepEqual(documented, checked);
});

test("consumer-owned ports have conforming providers and retain their scope, brands and readonly data", async () => {
  await withTypeScriptProject(packageRoot, async (project) => {
    const calls = await resolvedCalls(project, sourceRoot);

    const resolvedPorts = await Promise.all(
      upwardPorts.map(
        async (port) => await resolvePort(project, sourceRoot, port)
      )
    );

    const ports = resolvedPorts.map(({ name, contract }) => ({
      name,
      type: contract,
    }));

    const brands = await portBrandViolations(project, sourceRoot, ports);

    const boundaries = await Promise.all(
      ports.map(
        async ({ name, type }) => await readonlyViolations(project, type, name)
      )
    );

    assert.deepEqual(
      [
        ...(await portViolations(project, sourceRoot, calls)),
        ...(await layerOutputViolations(project, sourceRoot)),
        ...brands.flat().filter(Boolean),
        ...boundaries.flat(),
      ],
      []
    );
  });
});

test("Dispatch wait and Report filing cannot acquire durable record writes", async () => {
  await withFixtures(
    {
      "records-read-authority.ts": `
      import type { Effect } from "effect";
      import type { waitTool } from "#dispatch/wait.ts";
      import type { DefineTool } from "#platform/platform.ts";
      import type { issueDirective } from "#report/filing.ts";

      type ToolServices<T> = T extends DefineTool<infer R> ? R : never;
      type RecordWrites<T> = T extends { readonly Service: infer Shape }
        ? Extract<"commit" | "create" | "publish" | "settle", keyof Shape>
        : never;
      type NoRecordWrites<Writes extends never> = Writes;

      export type Wait = NoRecordWrites<RecordWrites<ToolServices<Parameters<typeof waitTool>[0]>>>;
      export type Filing = NoRecordWrites<RecordWrites<Effect.Services<ReturnType<typeof issueDirective>>>>;
    `,
    },
    () => null
  );
});

test("Review prefix and Dispatch hook registrations cannot acquire authoritative routing", async () => {
  await withFixtures(
    {
      "hook-routing-authority.ts": `
      import type { Effect } from "effect";
      import type { applySessionEvent, registerDispatch } from "#dispatch/dispatch.ts";
      import type { sessionPrefix } from "#review/review.ts";

      type ActiveLookup<T> = T extends { readonly Service: infer Service }
        ? Extract<"active", keyof Service>
        : never;
      type WithoutActive<Lookup extends never> = Lookup;

      export type Prefix = WithoutActive<ActiveLookup<Effect.Services<ReturnType<typeof sessionPrefix>>>>;
      export type Dispatch = WithoutActive<ActiveLookup<Effect.Services<ReturnType<typeof registerDispatch>>>>;
      export const station: ActiveLookup<Effect.Services<ReturnType<typeof applySessionEvent>>> = "active";
    `,
    },
    () => null
  );
});

test("persisted codecs and machine contexts preserve branded readonly data", async () => {
  await withTypeScriptProject(packageRoot, async (project) => {
    const contexts = await machineContexts(
      project,
      await resolvedCalls(project, sourceRoot)
    );

    assert.ok(contexts.length > 0, "No machine context schemas resolved");

    const surfaces = [
      ...(await persistedSurfaces(project, sourceRoot)),
      ...contexts,
    ];

    const brands = await dataBrandViolations(project, sourceRoot, surfaces);

    const boundaries = await Promise.all(
      surfaces.map(
        async ({ name, type }) =>
          await readonlyViolations(project, type, name, true)
      )
    );

    assert.deepEqual([...brands.filter(Boolean), ...boundaries.flat()], []);
  });
});

test("GUI, TUI and RPC exported signatures are free of server implementation types", async () => {
  await withTypeScriptProject(packageRoot, async (project) => {
    assert.deepEqual(
      await clientSignatureViolations(
        project,
        sourceRoot,
        await resolvedCalls(project, sourceRoot)
      ),
      []
    );
  });
});

test("port policy rejects a relocated service, an invalid Layer binding and a scoped method", async () => {
  await withFixtures(
    {
      "consumer.ts": 'export { Port } from "./wrong-owner.ts";',
      "wrong-owner.ts": `
      import { Context as C } from "effect";
      import type { Effect, Scope } from "effect";
      export class Port extends C.Service<Port, {
        readonly run: (input: string) => Effect.Effect<string, never, Scope.Scope>;
      }>()("test/Port") {}
    `,
      "provider.ts": `
      import { Layer as L } from "effect";
      import { Port as Alias } from "./consumer.ts";
      const wrong = { other: 1 } as never;
      export const layer = L.succeed(Alias, wrong);
    `,
    },
    async (project) => {
      const calls = await resolvedCalls(project, sourceRoot);
      assert.deepEqual(
        await portViolations(project, sourceRoot, calls, [
          { name: "Port", consumer: "consumer.ts", provider: "provider.ts" },
        ]),
        [
          "Port must be declared in consumer.ts",
          "Port.run leaks Scope.Scope",
          "provider.ts supplies an incompatible Port",
        ]
      );
    }
  );
});

test("data policy rejects mutable collections behind aliases and a widened nominal identifier", async () => {
  await withFixtures(
    {
      "boundary.ts": `
      import type { SealId } from "#seal/seal-id.ts";
      type Items = string[];
      type Cache = Map<string, number>;
      type Index = Set<string>;
      type Payload = Readonly<{ items: Items; cache: Cache; index: Index }>;
      type Projected = Readonly<Map<string, string>>;
      export type Boundary = Readonly<{ nested: Payload; projection: Projected; seal: string; good: SealId }>;
      export declare const value: Boundary;
    `,
    },
    async (project) => {
      const type = await exportedValueType(
        project,
        sourceRoot,
        "boundary.ts",
        "value"
      );

      assert.deepEqual(
        await readonlyViolations(project, type, "Boundary", true),
        [
          "Boundary.nested.cache exposes mutable Map",
          "Boundary.nested.index exposes mutable Set",
          "Boundary.nested.items exposes mutable Array",
          "Boundary.projection exposes mutable Map",
        ]
      );
      assert.equal(
        await brandViolation(
          project,
          await memberType(project.checker, type, "seal"),
          await namedBrand(project, sourceRoot, "SealId"),
          "Boundary.seal",
          "SealId"
        ),
        "Boundary.seal must preserve canonical SealId"
      );
    }
  );
});

test("client signatures reject hidden local server, Node platform and XState types", async () => {
  await withFixtures(
    {
      "client-fixture.ts": `
      import type { MultipartStream } from "@effect/platform-node/NodeMultipartParser";
      import type { AnyActorRef } from "xstate";
      import type { Handle } from "./server-fixture.ts";
      type Hidden<T> = Promise<Readonly<{ item: T }>>;
      export const use = (callback: () => Hidden<Handle>) => callback;
      export const pick = (stream: MultipartStream) => ({ stream });
      export type Callback = () => Hidden<AnyActorRef>;
    `,
      "server-fixture.ts": `
      import { Context } from "effect";
      export const Service = Context.Reference("test/Service", { defaultValue: () => true });
      export interface Handle { readonly secret: string }
    `,
    },
    async (project) => {
      const violations = await clientSignatureViolations(
        project,
        sourceRoot,
        await resolvedCalls(project, sourceRoot),
        ["client-fixture.ts"]
      );

      assert.ok(
        violations.some((violation) =>
          /:use .* from server-fixture\.ts/u.test(violation)
        ),
        violations.join("\n")
      );
      assert.ok(
        violations.some((violation) =>
          /:pick .* from @effect\/platform-node\//u.test(violation)
        ),
        violations.join("\n")
      );
      assert.ok(
        violations.some((violation) =>
          /:Callback .* from xstate\//u.test(violation)
        ),
        violations.join("\n")
      );
    }
  );
});
