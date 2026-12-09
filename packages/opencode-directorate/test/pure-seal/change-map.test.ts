import { test } from "bun:test";
// The Change Map: an external store of the sealed Diff-Graph, distilled by bounded stateless host generations.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Ref,
} from "effect";
import { TestClock } from "effect/testing";

import { GENERATION_TIMEOUT } from "../../src/platform/host/adapter.ts";
import {
  GitCommands,
  Host,
  HostGeneration,
  IO_CONCURRENCY,
} from "../../src/platform/platform.ts";
import { CaptureArtifacts } from "../../src/records/records.ts";
import { ContentHashSchema, DeltaNode } from "../../src/seal/graph.ts";
import {
  ChangeMaps,
  DISTILL_LINES,
  distillChangeMap,
  mapSeal,
  renderChangeMap,
  riskiestHunks,
} from "../../src/seal/map.ts";
import type { MapCluster } from "../../src/seal/map.ts";
import type { Seal } from "../../src/seal/record.ts";
import { FileEntry, Region } from "../../src/seal/region.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { scopedTest, scopedTestWith } from "../effect-test.ts";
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

/** A host whose stateless generation records each prompt and answers once `answer` is open. */
const answeringHost = Effect.fnUntraced(function* answeringHost() {
  const prompts = yield* Ref.make<readonly string[]>([]);
  const answer = yield* Deferred.make<true>();

  const text = ({ prompt }: { readonly prompt: string }) =>
    Ref.update(prompts, (all) => [...all, prompt]).pipe(
      Effect.andThen(Deferred.await(answer)),
      Effect.as({ text: "distilled" })
    );

  // SAFETY: the generation port reads only experimental.generate.text from its host.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    experimental: { generate: { text } },
  });

  return { answer, host, prompts };
});

/** The ChangeMaps store over `host`, counting each read of the sealed patch. */
const changeMaps = Effect.fnUntraced(function* changeMaps(
  host: Plugin.Context
) {
  const patchReads = yield* Ref.make(0);

  const maps = yield* Layer.build(
    ChangeMaps.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          HostGeneration.layer.pipe(Layer.provide(Layer.succeed(Host, host))),
          Layer.mock(GitCommands, {}),
          Layer.mock(CaptureArtifacts, {
            diffFile: () => "diff.patch",
            readDiff: () =>
              Ref.update(patchReads, (n) => n + 1).pipe(
                Effect.as("@@ -1 +1 @@\n-a\n+b")
              ),
          })
        )
      )
    )
  ).pipe(Effect.map(Context.get(ChangeMaps)));

  return { maps, patchReads };
});

/** A one-file, 3-line seal at `fingerprint`: mapped mechanically, far below the distillation threshold. */
const smallSeal = (fingerprint: string) =>
  bareSeal({
    files: [
      FileEntry.make({
        added: 2,
        path: "src/a.ts",
        removed: 1,
        status: "modified",
      }),
    ],
    fingerprint,
    id: SEAL,
  });

test(
  "[case:change-map-single-flight] concurrent queries of one large seal share one distillation: one generation per cluster and one patch read; a later query reads and generates nothing",
  scopedTest(function* singleFlight() {
    const { answer, host, prompts } = yield* answeringHost();
    const { maps, patchReads } = yield* changeMaps(host);
    const seal = largeSeal();

    // Both queries start before any generation answers.
    const query = maps
      .of(seal)
      .pipe(Effect.forkChild({ startImmediately: true }));

    const one = yield* query;
    const two = yield* query;

    yield* Deferred.succeed(answer, true);

    const first = yield* Fiber.join(one);
    const second = yield* Fiber.join(two);

    assert.equal(first, second, "both queries get the one map");
    assert.equal(
      (yield* Ref.get(prompts)).length,
      first.clusters.length,
      "[assert:one-generation-per-cluster] one generation per cluster, however many queries"
    );
    assert.equal(yield* Ref.get(patchReads), 1);

    assert.equal(yield* maps.of(seal), first);
    assert.equal(
      yield* Ref.get(patchReads),
      1,
      "[assert:hit-reads-no-patch] a kept map reads no patch"
    );
    assert.equal((yield* Ref.get(prompts)).length, first.clusters.length);
  })
);

test(
  "[case:change-map-lazy] a map at or below the threshold, or on a host without generation, reads no patch and generates nothing",
  scopedTest(function* staysMechanical() {
    const { host, prompts } = yield* answeringHost();
    const small = yield* changeMaps(host);
    const mapped = yield* small.maps.of(smallSeal("f"));

    assert.equal(mapped.distilledClusters, 0);
    assert.equal(
      yield* Ref.get(small.patchReads),
      0,
      "[assert:mechanical-reads-no-patch] a mechanical map reads no patch"
    );

    // SAFETY: a host without the experimental surface, as older hosts and the test doubles are.
    const bare = yield* changeMaps(Object.create(null) as Plugin.Context);
    const unsupported = yield* bare.maps.of(largeSeal());

    assert.equal(unsupported.distilledClusters, 0);
    assert.equal(unsupported.files.length, 42);
    assert.equal(yield* Ref.get(bare.patchReads), 0);
    assert.deepEqual(yield* Ref.get(prompts), []);
  })
);

test(
  "[case:change-map-bounded] the store keeps the last eight fingerprints: a ninth evicts the least recently used",
  scopedTest(function* evicts() {
    const { host } = yield* answeringHost();
    const { maps } = yield* changeMaps(host);
    const seals = Array.from({ length: 9 }, (_, i) => smallSeal(`node-${i}`));

    const isKept = (s: Seal) => maps.cached(s).pipe(Effect.map(Option.isSome));

    yield* Effect.forEach(seals, (s) => maps.of(s), { discard: true });

    const kept = yield* Effect.forEach(seals, isKept, { concurrency: 1 });

    assert.deepEqual(kept, [
      false,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
  })
);

/** A hunk region at patch lines `patchStart`–`patchEnd`. */
const hunk = (file: string, id: string, patchStart: number, patchEnd: number) =>
  Region.make({
    file,
    hunkStart: patchStart,
    id,
    newEnd: 1,
    newStart: 1,
    patchEnd,
    patchStart,
    readBy: [],
  });

test("the riskiest hunks skip one too large for the budget and keep the smaller ones after it", () => {
  const seal = bareSeal({
    files: [
      FileEntry.make({
        added: 9,
        path: "src/auth/big.ts",
        removed: 0,
        status: "modified",
      }),
      FileEntry.make({
        added: 1,
        path: "src/small.ts",
        removed: 0,
        status: "modified",
      }),
    ],
    regions: [
      hunk("src/auth/big.ts", "R1", 1, 10),
      hunk("src/small.ts", "R2", 11, 12),
    ],
  });

  const diff = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);

  assert.equal(
    riskiestHunks(mapSeal(seal), seal, diff, 5),
    ["### R2 src/small.ts", "line 11", "line 12"].join("\n")
  );
});

test("a 5,000-file change still renders the overview as one bounded page", () => {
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
});
