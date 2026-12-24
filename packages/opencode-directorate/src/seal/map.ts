import {
  Struct,
  Cache,
  Config,
  Context,
  Duration,
  Effect,
  Equal,
  Exit,
  Hash,
  Layer,
  Option,
  Schema,
} from "effect";

import { LensSchema } from "#ledger/entry.ts";
import { HostGeneration, IO_CONCURRENCY } from "#platform/platform.ts";
import { Count } from "#platform/stored.ts";
import { riskSurfaces } from "#review/routing.ts";
import type { Seal } from "#seal/record.ts";
import { regionExcerpts } from "#seal/region-page.ts";
import { FileStatusSchema } from "#seal/region.ts";
import { pathArea } from "#seal/repo-path.ts";
import { SealIdSchema } from "#seal/seal-id.ts";

const paths = Schema.Array(Schema.String);

/** One file the review reads, as the Change Map ranks it. */
export class MapFile extends Schema.Class<
  MapFile,
  { readonly brand: unique symbol }
>("directorate/MapFile")({
  added: Count,
  callers: paths,
  excluded: Schema.optional(Schema.String),
  path: Schema.String,
  publicApi: Schema.Boolean,
  regions: Count,
  removed: Count,
  risk: Count,
  status: FileStatusSchema,
  surfaces: Schema.Array(LensSchema),
}) {
  get lines() {
    return this.added + this.removed;
  }
}

export const MapSourceSchema = Schema.Literals(["mechanical", "distilled"]);

const isDistilledSource = Schema.is(MapSourceSchema.pick(["distilled"]));

/** Files reviewed together: one directory's changes, split so no cluster outgrows one micro-query. */
export class MapCluster extends Schema.Class<
  MapCluster,
  { readonly brand: unique symbol }
>("directorate/MapCluster")({
  files: paths,
  id: Schema.String,
  lines: Count,
  name: Schema.String,
  risk: Count,
  source: MapSourceSchema,
  summary: Schema.String,
}) {
  get isDistilled() {
    return isDistilledSource(this.source);
  }

  distilled(this: MapCluster, summary: string) {
    return new MapCluster(
      Struct.assign(this, { source: "distilled", summary } as const)
    );
  }
}

/** An import edge between two mapped code files: `caller` imports `callee`. */
export class CallerEdge extends Schema.Class<
  CallerEdge,
  { readonly brand: unique symbol }
>("directorate/CallerEdge")({
  callee: Schema.String,
  caller: Schema.String,
}) {}

const accountsForEveryFile = (map: {
  readonly clusters: readonly { readonly files: readonly string[] }[];
  readonly files: readonly { readonly path: string }[];
}) => {
  const clustered = new Set(map.clusters.flatMap((c) => c.files));

  return (
    clustered.size === map.files.length &&
    map.clusters.reduce((n, c) => n + c.files.length, 0) === clustered.size &&
    map.files.every((f) => clustered.has(f.path))
  );
};

/**
 * The queryable outline of a seal: every file the review reads (see `mappedFiles`), ranked by risk, in exactly one
 * cluster, with the public API surfaces it touches and the import edges between those files.
 */
export class ChangeMap extends Schema.Class<
  ChangeMap,
  { readonly brand: unique symbol }
>("directorate/ChangeMap")(
  Schema.Struct({
    callerEdges: Schema.Array(CallerEdge),
    clusters: Schema.Array(MapCluster),
    files: Schema.Array(MapFile),
    seal: SealIdSchema,
    totalLines: Count,
  }).check(
    Schema.makeFilter(
      (map) =>
        accountsForEveryFile(map) ||
        "every mapped file belongs to exactly one cluster"
    )
  )
) {
  get publicApi() {
    return this.files.filter((f) => f.publicApi);
  }

  get distilledClusters() {
    return this.clusters.filter((c) => c.isDistilled).length;
  }

  cluster(id: string) {
    return this.clusters.find((c) => c.id.toLowerCase() === id.toLowerCase());
  }

  withClusters(this: ChangeMap, clusters: readonly MapCluster[]) {
    return ChangeMap.make(Struct.assign(this, { clusters }));
  }
}

/**
 * Above this many lines to read (`DIRECTORATE_MAP_DISTILL_LINES`, 1,500 by default), a Change Map's clusters are
 * distilled by stateless host generation, and the seal result names the map as the first read.
 */
export const DistillLines = Config.Int("DIRECTORATE_MAP_DISTILL_LINES").pipe(
  Config.withDefault(1500)
);

/**
 * The files a review must read, which its Change Map ranks: the changed files of a diff, or every sealed whole file of a
 * repository or paths review (whose files are all unchanged).
 */
export const mappedFiles = (seal: Seal) =>
  seal.target.wholeFiles ? seal.files : seal.files.filter((f) => f.isChanged);

const CLUSTER_LINES = 400;

const CLUSTER_FILES = 12;

const EXCERPT_LINES = 240;

const SUMMARY_CHARS = 700;

/** How many paths one list on a rendered line names before it counts the rest. */
const LISTED_PATHS = 5;

const listed = (names: readonly string[], limit = LISTED_PATHS) =>
  names.length > limit
    ? `${names.slice(0, limit).join(", ")} and ${names.length - limit} more`
    : names.join(", ");

const fileRisk = (
  lines: number,
  surfaces: number,
  publicApi: boolean,
  callers: number
) =>
  3 * surfaces +
  (publicApi ? 2 : 0) +
  Math.min(callers, 3) +
  Math.min(5, Math.ceil(lines / 200));

const byRisk =
  <T extends { readonly risk: number }>(name: (item: T) => string) =>
  (a: T, b: T) =>
    b.risk - a.risk || name(a).localeCompare(name(b));

const edgesOf = (seal: Seal, mapped: ReadonlySet<string>) =>
  Object.entries(seal.delta?.imports ?? {})
    .filter(([caller]) => mapped.has(caller))
    .flatMap(([caller, callees]) =>
      callees
        .filter((callee) => mapped.has(callee) && callee !== caller)
        .map((callee) => CallerEdge.make({ callee, caller }))
    )
    .toSorted(
      (a, b) =>
        a.caller.localeCompare(b.caller) || a.callee.localeCompare(b.callee)
    );

const mechanicalSummary = (files: readonly MapFile[]) => {
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const surfaces = [...new Set(files.flatMap((f) => f.surfaces))];
  const api = files.flatMap((f) => (f.publicApi ? [f.path] : []));
  const inCluster = new Set(files.map((f) => f.path));

  const crossing = [
    ...new Set(
      files.flatMap((f) => f.callers.filter((c) => !inCluster.has(c)))
    ),
  ].toSorted((a, b) => a.localeCompare(b));

  return [
    `${files.length} file${files.length === 1 ? "" : "s"}, +${added} −${removed}`,
    surfaces.length ? `risk surfaces: ${surfaces.join(", ")}` : "",
    api.length ? `public API: ${listed(api)}` : "",
    crossing.length ? `called from: ${listed(crossing)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
};

const chunked = (files: readonly MapFile[]) => {
  const chunks: MapFile[][] = [];
  let lines = 0;

  for (const file of files) {
    const last = chunks.at(-1);
    const size = file.lines;

    if (last && last.length < CLUSTER_FILES && lines + size <= CLUSTER_LINES) {
      last.push(file);
      lines += size;
    } else {
      chunks.push([file]);
      lines = size;
    }
  }

  return chunks;
};

/**
 * The mechanical Change Map of a seal's `mappedFiles`: zero model tokens. Files are ranked by the risk surfaces they
 * touch, whether they export a public signature, how many mapped files import them, and their size; clusters group a directory's
 * files in risk order and are themselves ranked by total risk.
 */
export const mapSeal = (seal: Seal) => {
  const sealed = mappedFiles(seal);
  const edges = edgesOf(seal, new Set(sealed.map((f) => f.path)));
  const callersOf = Map.groupBy(edges, (e) => e.callee);
  const regionsOf = Map.groupBy(seal.regions, (r) => r.file);

  const files = sealed
    .map((f) => {
      const callers = (callersOf.get(f.path) ?? []).map((e) => e.caller);

      const surfaces = riskSurfaces(f.path);
      const publicApi = seal.delta?.declaresExports(f.path) ?? false;

      return MapFile.make({
        added: f.added,
        callers,
        excluded: f.excluded,
        path: f.path,
        publicApi,
        regions: regionsOf.get(f.path)?.length ?? 0,
        removed: f.removed,
        risk: fileRisk(
          f.added + f.removed,
          surfaces.length,
          publicApi,
          callers.length
        ),
        status: f.status,
        surfaces,
      });
    })
    .toSorted(byRisk((f) => f.path));

  const clusters = [...Map.groupBy(files, (f) => pathArea(f.path))]
    .flatMap(([name, grouped]) =>
      chunked(grouped).map((chunk, index, all) => ({
        files: chunk,
        name: all.length > 1 ? `${name} (${index + 1}/${all.length})` : name,
      }))
    )
    .map(({ files: chunk, name }) => ({
      chunk,
      name,
      risk: chunk.reduce((n, f) => n + f.risk, 0),
    }))
    .toSorted(byRisk(({ name }) => name))
    .map(({ chunk, name, risk }, index) =>
      MapCluster.make({
        files: chunk.map((f) => f.path),
        id: `C${index + 1}`,
        lines: chunk.reduce((n, f) => n + f.lines, 0),
        name,
        risk,
        source: "mechanical",
        summary: mechanicalSummary(chunk),
      })
    );

  return ChangeMap.make({
    callerEdges: edges,
    clusters,
    files,
    seal: seal.id,
    totalLines: files.reduce((n, f) => n + f.lines, 0),
  });
};

const excerptOf = (text: string) => {
  const lines = text.split("\n");

  return lines.length > EXCERPT_LINES
    ? [
        ...lines.slice(0, EXCERPT_LINES),
        `… ${lines.length - EXCERPT_LINES} more lines`,
      ].join("\n")
    : text;
};

const distillPrompt = (cluster: MapCluster, excerpt: string) =>
  [
    "Summarize one cluster of a sealed code change for a code reviewer's change map. State facts only: do not judge the code, guess at defects, or give advice.",
    "Answer in at most five short lines: what changed, the invariants or contracts it touches, public API changes, and which callers it affects.",
    `Cluster ${cluster.id} · ${cluster.name} · ${cluster.summary}`,
    `Diff excerpt:\n${excerptOf(excerpt)}`,
  ].join("\n\n");

const distilledText = (text: string) => {
  const trimmed = text.trim();

  return trimmed.length > SUMMARY_CHARS
    ? `${trimmed.slice(0, SUMMARY_CHARS - 1)}…`
    : trimmed;
};

/**
 * Distills each cluster's summary with one stateless host generation over its diff excerpt, at most
 * `IO_CONCURRENCY` at a time. A cluster whose excerpt or generation fails, times out, or returns nothing keeps the
 * mechanical summary.
 */
export const distillChangeMap = Effect.fnUntraced(function* distillChangeMap<
  E,
  R,
>(
  map: ChangeMap,
  excerpt: (cluster: MapCluster) => Effect.Effect<string, E, R>,
  generation: HostGeneration["Service"]
) {
  const clusters = yield* Effect.forEach(
    map.clusters,
    (cluster) =>
      excerpt(cluster).pipe(
        Effect.orElseSucceed(() => ""),
        Effect.flatMap((text) => generation.text(distillPrompt(cluster, text))),
        Effect.map((reply) =>
          reply.pipe(
            Option.map(distilledText),
            Option.filter((summary) => summary.length > 0),
            Option.match({
              onNone: () => cluster,
              onSome: (summary) => cluster.distilled(summary),
            })
          )
        )
      ),
    { concurrency: IO_CONCURRENCY }
  );

  return map.withClusters(clusters);
});

const OVERVIEW_CLUSTERS = 24;

const OVERVIEW_EDGES = 20;

const OVERVIEW_FILES = 30;

const fileLine = (f: MapFile) =>
  `- ${f.path} · ${f.status} +${f.added} −${f.removed} · ${f.regions} region${f.regions === 1 ? "" : "s"} · risk ${f.risk}${f.surfaces.length ? ` · ${f.surfaces.join(", ")}` : ""}${f.publicApi ? " · public API" : ""}${f.callers.length ? ` · called from ${listed(f.callers)}` : ""}${f.excluded !== undefined && f.excluded !== "" ? ` · withheld: ${f.excluded}` : ""}`;

const clusterLine = (c: MapCluster) =>
  `- ${c.id} ${c.name} · ${c.files.length} file${c.files.length === 1 ? "" : "s"}, ${c.lines} lines · risk ${c.risk}${c.isDistilled ? "" : " · mechanical"}\n  ${c.summary.replaceAll("\n", "\n  ")}`;

const more = (shown: number, total: number, what: string) =>
  total > shown ? [`… ${total - shown} more ${what}`] : [];

/** The map as a bounded page: the overview, or one cluster's files when `clusterId` names one. */
export const renderChangeMap = (map: ChangeMap, clusterId?: string) => {
  const head = `[change map ${map.seal} · ${map.files.length} files, ${map.totalLines} changed lines · ${map.files.length} of ${map.files.length} files accounted in ${map.clusters.length} clusters · ${map.distilledClusters ? `${map.distilledClusters} distilled` : "mechanical"}]`;

  if (clusterId !== undefined) {
    const cluster = map.cluster(clusterId);

    if (!cluster) {
      return `${head}\nNo cluster ${clusterId}; clusters are C1–C${map.clusters.length}.`;
    }

    const inCluster = new Set(cluster.files);
    const files = map.files.filter((f) => inCluster.has(f.path));

    return [
      head,
      clusterLine(cluster),
      "",
      "Files (highest risk first):",
      ...files.map(fileLine),
    ].join("\n");
  }

  const api = map.publicApi;

  return [
    head,
    "Clusters (highest risk first; pass cluster for its files, read regions with directorate_diff file):",
    ...map.clusters.slice(0, OVERVIEW_CLUSTERS).map(clusterLine),
    ...more(OVERVIEW_CLUSTERS, map.clusters.length, "clusters"),
    "",
    api.length
      ? `Public API surfaces touched: ${listed(
          api.map((f) => f.path),
          OVERVIEW_FILES
        )}`
      : "Public API surfaces touched: none",
    map.callerEdges.length
      ? `Caller edges (caller → callee): ${map.callerEdges
          .slice(0, OVERVIEW_EDGES)
          .map((e) => `${e.caller} → ${e.callee}`)
          .join(
            "; "
          )}${map.callerEdges.length > OVERVIEW_EDGES ? `; … ${map.callerEdges.length - OVERVIEW_EDGES} more` : ""}`
      : "Caller edges: none between changed files",
    "",
    "Highest-risk files:",
    ...map.files.slice(0, OVERVIEW_FILES).map(fileLine),
    ...more(OVERVIEW_FILES, map.files.length, "files (see each cluster)"),
  ].join("\n");
};

/**
 * The sealed patch's hunks of the highest-risk files, in risk order, up to `limit` lines: the high-risk excerpt a
 * neutral prep prefix carries. A hunk larger than the lines still left is skipped, so one oversized hunk never
 * leaves the excerpt empty while smaller, later hunks fit.
 */
export const riskiestHunks = (
  map: ChangeMap,
  seal: Seal,
  diff: readonly string[],
  limit: number
) => {
  const out: string[] = [];
  const regionsOf = Map.groupBy(seal.regions, (r) => r.file);

  for (const file of map.files) {
    for (const r of regionsOf.get(file.path) ?? []) {
      if (r.patchStart === 0) {
        continue;
      }

      const hunk = diff.slice(r.patchStart - 1, r.patchEnd);

      if (out.length + hunk.length + 1 > limit) {
        continue;
      }

      out.push(`### ${r.id} ${r.file}`, ...hunk);
    }
  }

  return out.join("\n");
};

const MAPS_KEPT = 8;

/** A Change Map's identity: the seal at one captured fingerprint, whose files, regions and patch never change. */
class MapKey implements Equal.Equal {
  readonly node: string;
  readonly seal: Seal;

  constructor(seal: Seal) {
    this.node = `${seal.id}@${seal.fingerprint}`;
    this.seal = seal;
  }

  [Equal.symbol](that: Equal.Equal): boolean {
    return (
      Schema.is(Schema.instanceOf(MapKey))(that) && that.node === this.node
    );
  }

  [Hash.symbol](): number {
    return Hash.string(this.node);
  }
}

const makeChangeMaps = Effect.gen(function* makeChangeMaps() {
  const generation = yield* HostGeneration;

  const distillLines = yield* DistillLines;

  /** Reads the sealed patch only for a map that is distilled at all. */
  const distilled = ({ seal }: MapKey) => {
    const map = mapSeal(seal);

    return !generation.supported || map.totalLines <= distillLines
      ? Effect.succeed(map)
      : regionExcerpts(seal).pipe(
          Effect.flatMap((excerpt) =>
            distillChangeMap(
              map,
              (cluster) =>
                excerpt(
                  seal.regions.filter((r) => cluster.files.includes(r.file))
                ),
              generation
            )
          )
        );
  };

  // Why: a failed patch read is not kept, so the next query reads again; concurrent queries share one lookup.
  const maps = yield* Cache.makeWith(distilled, {
    capacity: MAPS_KEPT,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  });

  return {
    /** The map already built for the seal's captured fingerprint, without waiting, reading, or generating anything. */
    cached: (seal: Seal) => Cache.getSuccess(maps, new MapKey(seal)),
    /**
     * The seal's Change Map, built once per captured fingerprint and kept for the last `MAPS_KEPT` fingerprints:
     * concurrent queries share one build, and later queries read it without generating again.
     */
    of: (seal: Seal) => Cache.get(maps, new MapKey(seal)),
  };
});

/** The Diff-Graph as an external store: each seal's Change Map, queried by overview or cluster. */
export class ChangeMaps extends Context.Service<
  ChangeMaps,
  Effect.Success<typeof makeChangeMaps>
>()("directorate/ChangeMaps") {
  static readonly make = makeChangeMaps;
  static readonly layer = Layer.effect(this, this.make);
}
