import { test } from "bun:test";
// The Change Map: an external store of the sealed Diff-Graph, distilled by bounded stateless host generations.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Exit, Fiber, Layer, Ref } from "effect";
import { TestClock } from "effect/testing";

import { GENERATION_TIMEOUT } from "../../src/platform/host/adapter.ts";
import {
  Host,
  HostGeneration,
  IO_CONCURRENCY,
} from "../../src/platform/platform.ts";
import { ContentHashSchema, DeltaNode } from "../../src/seal/graph.ts";
import {
  DISTILL_LINES,
  distillChangeMap,
  mapSeal,
  renderChangeMap,
} from "../../src/seal/map.ts";
import type { MapCluster } from "../../src/seal/map.ts";
import { FileEntry, Region } from "../../src/seal/region.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { scopedTestWith } from "../effect-test.ts";
import { bareSeal } from "../fixtures.ts";

const SEAL = SealIdSchema.make("directorate-20260101000000-abcdef");

/** Each directory and the extension of the files changed in it. */
const DIRECTORIES = [
  ["src/auth", "ts"],
  ["src/cache", "ts"],
  ["src/core", "ts"],
  ["src/ui", "tsx"],
  ["docs", "md"],
] as const;

/** 42 changed files of 200 lines each (8,400 changed lines) across five directories, with imports between them. */
const largeSeal = () => {
  const paths = Array.from({ length: 42 }, (_, i) => {
    const [dir, extension] = DIRECTORIES[i % DIRECTORIES.length] ?? [];

    return `${dir}/file${String(i).padStart(2, "0")}.${extension}`;
  });

  const code = paths.filter((p) => !p.endsWith(".md"));

  return bareSeal({
    delta: DeltaNode.make({
      baseSha: "base",
      depth: 0,
      exports: Object.fromEntries(
        code
          .filter((p) => p.startsWith("src/auth/"))
          .map((p) => [p, ContentHashSchema.make(`sig-${p}`)])
      ),
      files: Object.fromEntries(
        paths.map((p) => [p, ContentHashSchema.make(`h-${p}`)])
      ),
      headSha: "head",
      id: SEAL,
      imports: Object.fromEntries(
        code
          .filter((p) => !p.startsWith("src/auth/"))
          .map((p) => [p, ["src/auth/file00.ts"]])
      ),
      postImage: "commit",
      root: SEAL,
    }),
    files: paths.map((path) =>
      FileEntry.make({ added: 150, path, removed: 50, status: "modified" })
    ),
    id: SEAL,
    regions: paths.map((file, i) =>
      Region.make({
        file,
        id: `R${i + 1}`,
        newEnd: 150,
        newStart: 1,
        patchEnd: 210,
        patchStart: 1,
        readBy: [],
      })
    ),
  });
};

/** A host whose stateless generation takes a second, records how many run at once, and never answers for `stuck`. */
const generatingHost = Effect.fnUntraced(function* generatingHost(
  stuck: string
) {
  const running = yield* Ref.make(0);
  const peak = yield* Ref.make(0);
  const prompts = yield* Ref.make<readonly string[]>([]);

  const text = Effect.fnUntraced(function* generate({
    prompt,
  }: {
    readonly prompt: string;
  }) {
    yield* Ref.update(prompts, (all) => [...all, prompt]);
    const now = yield* Ref.updateAndGet(running, (n) => n + 1);
    yield* Ref.update(peak, (p) => Math.max(p, now));

    if (prompt.includes(`Cluster ${stuck} `)) {
      return yield* Effect.never;
    }

    yield* Effect.sleep("1 second");
    yield* Ref.update(running, (n) => n - 1);

    return { text: `  distilled: ${prompt.split("\n")[4] ?? ""}  ` };
  });

  // SAFETY: the generation port reads only experimental.generate.text from its host.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    experimental: { generate: { text } },
  });

  const generation = yield* HostGeneration.pipe(
    Effect.provide(
      HostGeneration.layer.pipe(Layer.provide(Layer.succeed(Host, host)))
    )
  );

  return { generation, peak, prompts };
});

const excerpt = (cluster: MapCluster) =>
  Effect.succeed(cluster.files.map((f) => `### ${f}`).join("\n"));

test(
  "[case:change-map-distill] an 8,400-line seal maps every file into one risk-ranked cluster and distills the clusters through bounded, timed stateless generations",
  scopedTestWith(TestClock.layer())(function* distillsALargeSeal() {
    const seal = largeSeal();
    const mapped = yield* Effect.exit(Effect.sync(() => mapSeal(seal)));

    assert.ok(
      Exit.isSuccess(mapped),
      "[assert:every-file-accounted] the map builds only when every changed file is in exactly one cluster"
    );

    const mechanical = mapped.value;

    assert.equal(mechanical.totalLines, 8400);
    assert.ok(mechanical.totalLines > DISTILL_LINES);
    assert.deepEqual(
      mechanical.clusters.flatMap((c) => c.files).toSorted(),
      seal.files.map((f) => f.path).toSorted(),
      "every changed file is in exactly one cluster"
    );
    assert.match(
      mechanical.clusters[0]?.name ?? "",
      /^src\/auth/u,
      "the security surface with the public API and its callers ranks first"
    );
    assert.ok(
      mechanical.clusters.every((c) => c.lines <= 400),
      "no cluster outgrows one micro-query"
    );
    assert.equal(
      mechanical.callerEdges.filter((e) => e.callee === "src/auth/file00.ts")
        .length,
      seal.files.filter(
        (f) => !f.path.startsWith("src/auth/") && !f.path.endsWith(".md")
      ).length
    );

    const { generation, peak, prompts } = yield* generatingHost("C2");

    const distilling = yield* distillChangeMap(
      mechanical,
      excerpt,
      DISTILL_LINES,
      generation
    ).pipe(Effect.forkChild);

    // Each step lets the queries that started during the last one reach their own sleeps and deadlines.
    yield* TestClock.adjust(GENERATION_TIMEOUT).pipe(
      Effect.repeat({
        times: 10,
        until: () => distilling.pollUnsafe() !== undefined,
      })
    );

    assert.ok(
      distilling.pollUnsafe() !== undefined,
      "[assert:timeout-falls-back] a generation that never answers does not hold the map past its deadline"
    );

    const map = yield* Fiber.join(distilling);
    const asked = yield* Ref.get(prompts);

    assert.equal(asked.length, map.clusters.length, "one query per cluster");
    assert.ok(
      (yield* Ref.get(peak)) <= IO_CONCURRENCY,
      "[assert:generation-bounded] no more than IO_CONCURRENCY generations run at once"
    );
    assert.ok(
      map.clusters.length > IO_CONCURRENCY,
      "more clusters than may run at once"
    );
    assert.ok((yield* Ref.get(peak)) > 1, "clusters are queried in parallel");
    assert.equal(
      map.cluster("C2")?.isDistilled,
      false,
      "a generation past its deadline keeps the mechanical summary"
    );
    assert.equal(map.distilledClusters, map.clusters.length - 1);
    assert.match(map.cluster("C1")?.summary ?? "", /^distilled: Cluster C1 /u);
    assert.ok(
      asked.every((prompt) => !/F\d+|finding|candidate/iu.test(prompt)),
      "queries carry the change, never dossier entries"
    );

    const overview = renderChangeMap(map);

    assert.match(
      overview,
      /42 files, 8400 changed lines · 42 of 42 files accounted in \d+ clusters · \d+ distilled/u
    );
    assert.ok(
      overview.split("\n").length <= 120,
      "the overview is a bounded page"
    );
    assert.match(
      renderChangeMap(map, "c1"),
      /^Files \(highest risk first\):$/mu
    );
  })
);

test(
  "a change at or below the threshold, or a host without generation, keeps the mechanical map without a single query; a 5,000-file change still renders a bounded page",
  scopedTestWith(TestClock.layer())(function* staysMechanical() {
    const seal = largeSeal();
    const { generation, prompts } = yield* generatingHost("none");

    const small = yield* distillChangeMap(
      mapSeal(seal),
      excerpt,
      10_000,
      generation
    );

    assert.equal(small.distilledClusters, 0);
    assert.deepEqual(yield* Ref.get(prompts), []);

    // SAFETY: a host without the experimental surface, as older hosts and the test doubles are.
    const bare = Object.create(null) as Plugin.Context;

    const absent = yield* HostGeneration.pipe(
      Effect.provide(
        HostGeneration.layer.pipe(Layer.provide(Layer.succeed(Host, bare)))
      )
    );

    assert.equal(absent.supported, false);

    const unsupported = yield* distillChangeMap(
      mapSeal(seal),
      excerpt,
      DISTILL_LINES,
      absent
    );

    assert.equal(unsupported.distilledClusters, 0);
    assert.equal(unsupported.files.length, 42);

    const paths = Array.from({ length: 5000 }, (_, i) => `src/api/f${i}.ts`);

    const huge = mapSeal(
      bareSeal({
        delta: DeltaNode.make({
          baseSha: "base",
          depth: 0,
          exports: Object.fromEntries(
            paths.map((p) => [p, ContentHashSchema.make(p)])
          ),
          files: Object.fromEntries(
            paths.map((p) => [p, ContentHashSchema.make(p)])
          ),
          headSha: "head",
          id: SEAL,
          imports: Object.fromEntries(paths.map((p) => [p, [paths[0] ?? p]])),
          postImage: "commit",
          root: SEAL,
        }),
        files: paths.map((path) =>
          FileEntry.make({ added: 2, path, removed: 1, status: "modified" })
        ),
        id: SEAL,
      })
    );

    const page = renderChangeMap(huge);

    assert.equal(huge.files.length, 5000);
    assert.ok(page.split("\n").length <= 120);
    assert.ok(
      page.length <= 16_000,
      `the overview stays one bounded page (${page.length} characters)`
    );
  })
);
