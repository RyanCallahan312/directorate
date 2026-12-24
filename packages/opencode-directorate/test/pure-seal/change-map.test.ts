import { test } from "bun:test";
// The Change Map: an external store of the sealed Diff-Graph, distilled by bounded stateless host generations.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Ref,
  Result,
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
import { sealSummary } from "../../src/review/binding/summary.ts";
import { ContentHashSchema, DeltaNode } from "../../src/seal/graph.ts";
import {
  ChangeMaps,
  distillChangeMap,
  DistillLines,
  mapSeal,
  renderChangeMap,
  riskiestHunks,
} from "../../src/seal/map.ts";
import type { MapCluster } from "../../src/seal/map.ts";
import type { Seal } from "../../src/seal/record.ts";
import { FileEntry, Region } from "../../src/seal/region.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { Target } from "../../src/seal/target.ts";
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

/** A one-file seal at `fingerprint` with `lines` added lines in one hunk. */
const oneFileSeal = (fingerprint: string, lines = 3) =>
  bareSeal({
    files: [
      FileEntry.make({
        added: lines,
        path: "src/a.ts",
        removed: 0,
        status: "modified",
      }),
    ],
    fingerprint,
    id: SEAL,
    regions: [
      Region.make({
        file: "src/a.ts",
        hunkStart: 1,
        id: "R1",
        newEnd: lines,
        newStart: 1,
        patchEnd: 3,
        patchStart: 1,
        readBy: [],
      }),
    ],
  });

/** Same-directory files of `lines` added lines each. */
const filesIn = (dir: string, sizes: readonly number[]) =>
  bareSeal({
    files: sizes.map((added, i) =>
      FileEntry.make({
        added,
        path: `${dir}/f${String(i + 1).padStart(2, "0")}.ts`,
        removed: 0,
        status: "modified",
      })
    ),
    id: SEAL,
  });

const clustersOf = (seal: Seal) =>
  mapSeal(seal).clusters.map((c) => [c.name, c.files.length, c.lines]);

// ---------- pure: the mechanical map ----------

test("[case:change-map-accounts] the mechanical map of an 8,400-line seal accounts for every changed file in exactly one cluster", () => {
  const seal = largeSeal();
  const mapped = Result.try(() => mapSeal(seal));

  assert.ok(
    Result.isSuccess(mapped),
    "[assert:every-file-accounted] the map builds only when every changed file is in exactly one cluster"
  );
  assert.equal(mapped.success.totalLines, 8400);
  assert.deepEqual(
    mapped.success.clusters.flatMap((c) => c.files).toSorted(),
    seal.files.map((f) => f.path).toSorted()
  );
});

/** Four files: a security file with a public signature imported by two others, an API file, a doc, and a view. */
const RANKED = [
  ["src/auth/session.ts", 40, 10],
  ["src/api/routes.ts", 20, 0],
  ["src/ui/view.tsx", 5, 5],
  ["docs/guide.md", 3, 1],
] as const;

const rankedSeal = () =>
  bareSeal({
    delta: DeltaNode.make({
      baseSha: "base",
      depth: 0,
      exports: { "src/auth/session.ts": ContentHashSchema.make("sig") },
      files: Object.fromEntries(
        RANKED.map(([p]) => [p, ContentHashSchema.make(p)])
      ),
      headSha: "head",
      id: SEAL,
      imports: {
        "src/api/routes.ts": ["src/auth/session.ts"],
        "src/ui/view.tsx": ["src/auth/session.ts", "src/api/routes.ts"],
      },
      postImage: "commit",
      root: SEAL,
    }),
    files: RANKED.map(([path, added, removed]) =>
      FileEntry.make({ added, path, removed, status: "modified" })
    ),
    id: SEAL,
    regions: RANKED.map(([file], i) =>
      Region.make({
        file,
        id: `R${i + 1}`,
        newEnd: 2,
        newStart: 1,
        patchEnd: 2,
        patchStart: 1,
        readBy: [],
      })
    ),
  });

test("files rank by risk surface, public API, changed callers and size; clusters rank by total risk, ties by name", () => {
  const map = mapSeal(rankedSeal());

  assert.deepEqual(
    map.files.map((f) => [f.path, f.risk, f.callers]),
    [
      ["src/auth/session.ts", 8, ["src/api/routes.ts", "src/ui/view.tsx"]],
      ["src/api/routes.ts", 5, ["src/ui/view.tsx"]],
      ["docs/guide.md", 4, []],
      ["src/ui/view.tsx", 4, []],
    ]
  );
  assert.deepEqual(
    map.clusters.map((c) => [c.id, c.name, c.risk]),
    [
      ["C1", "src/auth", 8],
      ["C2", "src/api", 5],
      ["C3", "docs", 4],
      ["C4", "src/ui", 4],
    ]
  );
});

test("a repository or paths review maps every sealed whole file; a diff maps only its changed files", () => {
  const whole = [
    FileEntry.make({
      added: 1200,
      path: "src/core/engine.ts",
      removed: 0,
      status: "unchanged",
    }),
    FileEntry.make({
      added: 400,
      path: "docs/guide.md",
      removed: 0,
      status: "unchanged",
    }),
  ];

  const repository = mapSeal(
    bareSeal({ files: whole, id: SEAL, target: Target.make({ kind: "paths" }) })
  );

  assert.deepEqual(
    repository.files.map((f) => [f.path, f.lines, f.publicApi]),
    [
      ["docs/guide.md", 400, false],
      ["src/core/engine.ts", 1200, false],
    ]
  );
  assert.deepEqual(repository.clusters.flatMap((cl) => cl.files).toSorted(), [
    "docs/guide.md",
    "src/core/engine.ts",
  ]);
  assert.equal(repository.totalLines, 1600);

  const diff = mapSeal(
    bareSeal({
      files: [
        ...whole,
        FileEntry.make({
          added: 3,
          path: "src/a.ts",
          removed: 1,
          status: "modified",
        }),
      ],
      id: SEAL,
    })
  );

  assert.deepEqual(
    diff.files.map((f) => f.path),
    ["src/a.ts"]
  );
});

test("the overview lists clusters, public API, caller edges and the riskiest files; a cluster page lists its files", () => {
  const map = mapSeal(rankedSeal());
  const head = `[change map ${SEAL} · 4 files, 84 changed lines · 4 of 4 files accounted in 4 clusters · mechanical]`;

  assert.equal(
    renderChangeMap(map),
    [
      head,
      "Clusters (highest risk first; pass cluster for its files, read regions with directorate_diff file):",
      "- C1 src/auth · 1 file, 50 lines · risk 8 · mechanical",
      "  1 file, +40 −10 · risk surfaces: security · public API: src/auth/session.ts · called from: src/api/routes.ts, src/ui/view.tsx",
      "- C2 src/api · 1 file, 20 lines · risk 5 · mechanical",
      "  1 file, +20 −0 · risk surfaces: impact · called from: src/ui/view.tsx",
      "- C3 docs · 1 file, 4 lines · risk 4 · mechanical",
      "  1 file, +3 −1 · risk surfaces: docs",
      "- C4 src/ui · 1 file, 10 lines · risk 4 · mechanical",
      "  1 file, +5 −5 · risk surfaces: ux",
      "",
      "Public API surfaces touched: src/auth/session.ts",
      "Caller edges (caller → callee): src/api/routes.ts → src/auth/session.ts; src/ui/view.tsx → src/api/routes.ts; src/ui/view.tsx → src/auth/session.ts",
      "",
      "Highest-risk files:",
      "- src/auth/session.ts · modified +40 −10 · 1 region · risk 8 · security · public API · called from src/api/routes.ts, src/ui/view.tsx",
      "- src/api/routes.ts · modified +20 −0 · 1 region · risk 5 · impact · called from src/ui/view.tsx",
      "- docs/guide.md · modified +3 −1 · 1 region · risk 4 · docs",
      "- src/ui/view.tsx · modified +5 −5 · 1 region · risk 4 · ux",
    ].join("\n")
  );
  assert.equal(
    renderChangeMap(map, "c2"),
    [
      head,
      "- C2 src/api · 1 file, 20 lines · risk 5 · mechanical",
      "  1 file, +20 −0 · risk surfaces: impact · called from: src/ui/view.tsx",
      "",
      "Files (highest risk first):",
      "- src/api/routes.ts · modified +20 −0 · 1 region · risk 5 · impact · called from src/ui/view.tsx",
    ].join("\n")
  );
  assert.equal(
    renderChangeMap(map, "C9"),
    `${head}\nNo cluster C9; clusters are C1–C4.`
  );
});

test("a directory's files split into clusters of at most 12 files and 400 lines; one larger file is a cluster of its own", () => {
  assert.deepEqual(
    clustersOf(
      filesIn(
        "src/x",
        Array.from({ length: 12 }, () => 10)
      )
    ),
    [["src/x", 12, 120]]
  );
  assert.deepEqual(
    clustersOf(
      filesIn(
        "src/x",
        Array.from({ length: 13 }, () => 10)
      )
    ),
    [
      ["src/x (1/2)", 12, 120],
      ["src/x (2/2)", 1, 10],
    ]
  );
  assert.deepEqual(clustersOf(filesIn("src/y", [450, 10])), [
    ["src/y (1/2)", 1, 450],
    ["src/y (2/2)", 1, 10],
  ]);
});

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

// ---------- fake host: distillation ----------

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
  const host = fromPartial<Plugin.Context>({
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
  "[case:change-map-distill] an 8,400-line map's clusters are distilled through bounded, timed stateless generations",
  scopedTestWith(TestClock.layer())(function* distillsALargeSeal() {
    const mechanical = mapSeal(largeSeal());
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
  })
);

test(
  "a generation that fails yields nothing, and a blank one keeps the cluster's mechanical summary",
  scopedTest(function* failsOrBlank() {
    // SAFETY: the generation port reads only experimental.generate.text from its host.
    const failing = fromPartial<Plugin.Context>({
      experimental: {
        generate: { text: () => Effect.fail("down") },
      },
    });

    const generation = yield* HostGeneration.pipe(
      Effect.provide(HostGeneration.layer),
      Effect.provideService(Host, failing)
    );

    assert.deepEqual(yield* generation.text("p"), Option.none());

    const mechanical = mapSeal(rankedSeal());

    const blank = yield* distillChangeMap(mechanical, excerpt, {
      supported: true,
      text: () => Effect.succeedSome("  \n "),
    });

    assert.deepEqual(blank.clusters, mechanical.clusters);
  })
);

// ---------- fake host: the ChangeMaps store ----------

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
  const host = fromPartial<Plugin.Context>({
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
            snapDir: () => "snapshot",
            baseDir: () => "base",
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

test(
  "[case:change-map-threshold] only a map above DIRECTORATE_MAP_DISTILL_LINES (1,500 by default) reads its patch and is distilled",
  scopedTest(function* threshold() {
    const { answer, host } = yield* answeringHost();

    yield* Deferred.succeed(answer, true);

    const outcomes = yield* Effect.forEach(
      [1499, 1500, 1501],
      (lines) =>
        Effect.gen(function* outcome() {
          const { maps, patchReads } = yield* changeMaps(host);
          const map = yield* maps.of(oneFileSeal(`n${lines}`, lines));

          return [lines, map.distilledClusters, yield* Ref.get(patchReads)];
        }),
      { concurrency: 1 }
    );

    assert.deepEqual(outcomes, [
      [1499, 0, 0],
      [1500, 0, 0],
      [1501, 1, 1],
    ]);
  })
);

/** Whether a seal result names directorate_map as the first read. */
const mapsFirst = (summary: string) =>
  summary.split("\n").some((l) => l.startsWith("Next: call directorate_map"));

test(
  "the seal result names the Change Map first exactly when DIRECTORATE_MAP_DISTILL_LINES distills it, by default and when set",
  scopedTest(function* sharedThreshold() {
    const { answer, host } = yield* answeringHost();

    yield* Deferred.succeed(answer, true);

    const outcomes = yield* Effect.forEach(
      [
        [{}, [1500, 1501]],
        [{ DIRECTORATE_MAP_DISTILL_LINES: "100" }, [100, 101]],
      ] as const,
      ([env, sizes]) =>
        Effect.gen(function* configured() {
          const { maps } = yield* changeMaps(host);
          const distillLines = yield* DistillLines;

          return yield* Effect.forEach(
            sizes,
            (lines) =>
              maps
                .of(oneFileSeal(`c${lines}`, lines))
                .pipe(
                  Effect.map((map) => [
                    lines,
                    map.distilledClusters,
                    mapsFirst(
                      sealSummary(oneFileSeal(`c${lines}`, lines), distillLines)
                    ),
                  ])
                ),
            { concurrency: 1 }
          );
        }).pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))
          )
        ),
      { concurrency: 1 }
    );

    assert.deepEqual(outcomes, [
      [
        [1500, 0, false],
        [1501, 1, true],
      ],
      [
        [100, 0, false],
        [101, 1, true],
      ],
    ]);
  })
);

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
    const mapped = yield* small.maps.of(oneFileSeal("f"));

    assert.equal(mapped.distilledClusters, 0);
    assert.equal(
      yield* Ref.get(small.patchReads),
      0,
      "[assert:mechanical-reads-no-patch] a mechanical map reads no patch"
    );

    // SAFETY: a host without the experimental surface, as older hosts and the test doubles are.
    const bare = yield* changeMaps(fromPartial<Plugin.Context>({}));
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
    const seals = Array.from({ length: 9 }, (_, i) => oneFileSeal(`node-${i}`));

    const isKept = (s: Seal) => maps.cached(s).pipe(Effect.map(Option.isSome));

    yield* Effect.forEach(seals, (s) => maps.of(s), {
      concurrency: 1,
      discard: true,
    });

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
