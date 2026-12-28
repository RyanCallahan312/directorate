import { Effect, Schema } from "effect";
import type { FileSystem, Path } from "effect";

import type { Actor } from "#agents/agent.ts";
import type { SessionId } from "#platform/host-id.ts";
import {
  actorFromToolContext,
  optional,
  positiveInt,
  str,
  strArr,
} from "#platform/platform.ts";
import type {
  DefineTool,
  GitCommands,
  GitHistory,
} from "#platform/platform.ts";
import { sealIdOf } from "#records/records.ts";
import type { CaptureArtifacts } from "#records/records.ts";
import { NotInSeal } from "#seal/content.ts";
import {
  coverageSummary,
  dispose,
  markShown,
  nextRegions,
} from "#seal/coverage.ts";
import type { Shown } from "#seal/coverage.ts";
import { PlanPending, ToolCall } from "#seal/door.ts";
import { ChangeMaps, renderChangeMap } from "#seal/map.ts";
import { partitionsOf, PartitionNumberSchema } from "#seal/partitions.ts";
import type { Seal } from "#seal/record.ts";
import { DispositionSchema, readerOf, SideSchema } from "#seal/region.ts";
import type { Reader } from "#seal/region.ts";
import { RepoPath, RepoScope } from "#seal/repo-path.ts";
import { ReviewDoor, withBudgetFooter } from "#seal/sessions.ts";
import {
  grepSealed,
  history,
  HistoryKindSchema,
  InvalidRead,
  listFiles,
  readLines,
  renderRegions,
} from "#seal/views.ts";

type ReadTool = DefineTool<
  | ChangeMaps
  | ReviewDoor
  | CaptureArtifacts
  | GitCommands
  | GitHistory
  | FileSystem.FileSystem
  | Path.Path
>;

const DiffInputSchema = Schema.Struct({
  file: optional(RepoPath),
  from: optional(positiveInt),
  partition: optional(PartitionNumberSchema),
  regions: optional(strArr),
  seal: str,
});

class DiffPageRequest extends Schema.Class<
  DiffPageRequest,
  { readonly brand: unique symbol }
>("directorate/DiffPageRequest")(
  DiffInputSchema.mapFields((fields) => ({
    file: fields.file,
    from: fields.from,
    partition: fields.partition,
    regions: fields.regions,
  }))
) {
  select(
    seal: Seal,
    reader: Reader
  ): ReturnType<typeof nextRegions> | undefined {
    if (this.partition === undefined) {
      return nextRegions(seal, reader, { file: this.file, ids: this.regions });
    }

    const group = partitionsOf(seal)[this.partition - 1];

    return group &&
      this.file === undefined &&
      this.regions === undefined &&
      this.from === undefined
      ? nextRegions(seal, reader, { partition: group })
      : undefined;
  }

  acceptsBodyOffset(seal: Seal) {
    return (
      this.from === undefined ||
      Boolean(seal.reportedAt && this.regions?.length === 1)
    );
  }

  get firstBodyOffset() {
    return this.from === undefined ? undefined : this.from - 1;
  }

  get emptyText() {
    if (this.partition !== undefined) {
      return `No unread regions left in partition ${this.partition}. Check the full inventory before filing.`;
    }

    return Boolean(this.regions?.length) || Boolean(this.file)
      ? "No matching regions."
      : "All regions have been read.";
  }
}

const diffTail = (
  cov: ReturnType<typeof coverageSummary>,
  shown: readonly Shown[],
  notShown: readonly string[],
  owner: boolean
) =>
  [
    owner
      ? `[coverage ${cov.read}/${cov.total}${cov.inherited.length ? ` (${cov.inherited.length} inherited)` : ""}${
          cov.unread.length
            ? ` · next unread: ${cov.unread
                .slice(0, 8)
                .map((r) => r.id)
                .join(" ")}`
            : " · all regions read"
        }]`
      : `[shown ${shown
          .map((s) => {
            const progress = s.complete ? "" : " (partial; call again)";

            return `${s.id}${s.missing === true ? " (unavailable)" : progress}`;
          })
          .join(" ")}]`,
    notShown.length
      ? `[not shown yet: ${notShown.slice(0, 40).join(" ")}${notShown.length > 40 ? ` and ${notShown.length - 40} more` : ""}; request them next]`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

const renderDiffPage = Effect.fnUntraced(function* renderDiffPage(
  seal: Seal,
  input: typeof DiffInputSchema.Type,
  a: Actor
) {
  const reader = readerOf(a.session, seal.ownerSession);
  const page = DiffPageRequest.make(input);

  const selection = page.select(seal, reader);

  if (!selection) {
    return yield* new InvalidRead({
      message: "Use a listed partition number by itself with the seal.",
    });
  }

  const { picked, omitted } = selection;

  if (!page.acceptsBodyOffset(seal)) {
    return yield* new InvalidRead({
      message: seal.reportedAt
        ? "from continues one region: pass exactly one region id with it."
        : `${seal.id} is open, so directorate_diff continues long regions by itself: call it again without from.`,
    });
  }

  if (!picked.length) {
    return {
      out: yield* withBudgetFooter(seal, page.emptyText, a),
    };
  }

  const { text, shown } = yield* renderRegions(
    seal,
    picked,
    reader,
    page.firstBodyOffset
  );

  const read = seal.reportedAt ? seal : markShown(seal, shown, reader);
  const notShown = [...omitted, ...picked.slice(shown.length).map((r) => r.id)];
  const head = `[seal ${seal.id} · base ${seal.baseLabel} · head ${seal.headLabel} · columns: old line, new line]`;
  const tail = diffTail(coverageSummary(read), shown, notShown, reader.owner);

  return {
    out: yield* withBudgetFooter(read, `${head}\n${text}\n\n${tail}`, a),
    seal: read === seal ? undefined : read,
  };
});

const diffTool = (tool: ReadTool) => {
  tool({
    description:
      "Read sealed diff regions with old and new line numbers (or whole-file regions for paths targets). With only the seal, returns your next unread chunk; or pass region ids, a file, or a partition number for its next unread chunk. Long regions continue on the next call; the sealing session's complete reads count toward the coverage gate. A reported seal records nothing: to page a long region of one, pass that region alone with from, the body line its continuation names.",
    *execute(input, c, name) {
      const a = actorFromToolContext(c);

      return yield* (yield* ReviewDoor).mutate(
        yield* sealIdOf(input.seal, "door"),
        ToolCall.make({
          actor: a,
          reported: "shown",
          tool: name,
        }),
        ({ seal }) => renderDiffPage(seal, input, a)
      );
    },
    input: DiffInputSchema,
    name: "directorate_diff",
  });
};

const reviewable = Effect.fnUntraced(function* reviewable(
  session: SessionId,
  id: string
) {
  const seal = yield* (yield* ReviewDoor).sealFor(
    session,
    yield* sealIdOf(id, "lookup")
  );

  if (seal.planning && !seal.reportedAt) {
    return yield* new PlanPending({ seal: seal.id });
  }

  return seal;
});

const fileTool = (tool: ReadTool) => {
  tool({
    description:
      "Read a file as sealed (new side = reviewed post-image, old side = base), with line numbers. Unchanged files come from the base; installed dependencies (gitignored node_modules, vendor, venv) from disk. Secret-like paths and .git are withheld.",
    *execute(input, c) {
      const seal = yield* reviewable(c.sessionID, input.seal);

      return yield* withBudgetFooter(
        seal,
        yield* readLines(
          seal,
          input.path,
          input.side ?? "new",
          input.start,
          input.end
        ),
        actorFromToolContext(c)
      );
    },
    files: (input) => [input.path],
    input: Schema.Struct({
      end: optional(positiveInt),
      path: RepoPath,
      seal: str,
      side: optional(SideSchema),
      start: optional(positiveInt),
    }),
    name: "directorate_read",
  });
};

const filesTool = (tool: ReadTool) => {
  tool({
    description:
      "List file names at the seal (the pinned revision or the base tree plus captured index or working-tree changes), optionally under one directory. Withheld files are marked. A dependency directory (node_modules, vendor, venv, …) with nothing sealed is listed one level from disk, with each link's resolved target: use it to find installed files for directorate_read instead of guessing paths.",
    *execute(input, c) {
      const seal = yield* reviewable(c.sessionID, input.seal);

      return yield* withBudgetFooter(
        seal,
        yield* listFiles(seal, input.dir),
        actorFromToolContext(c)
      );
    },
    input: Schema.Struct({ dir: optional(RepoScope), seal: str }),
    name: "directorate_ls",
  });
};

const grepTool = (tool: ReadTool) => {
  tool({
    description:
      "Search code with git grep (extended regex unless fixed; literal paths; no pager or shell). Searches the pinned revision with any captured index and working-tree changes applied. Confirm deciding lines with directorate_read.",
    *execute(input, c) {
      const seal = yield* reviewable(c.sessionID, input.seal);

      return yield* withBudgetFooter(
        seal,
        yield* grepSealed(seal, input.pattern, {
          fixed: input.fixed,
          ignoreCase: input.ignore_case,
          paths: input.paths,
        }),
        actorFromToolContext(c)
      );
    },
    input: Schema.Struct({
      fixed: optional(Schema.Boolean),
      ignore_case: optional(Schema.Boolean),
      paths: optional(Schema.Array(RepoScope)),
      pattern: str,
      seal: str,
    }),
    name: "directorate_grep",
  });
};

const historyTool = (tool: ReadTool) => {
  tool({
    description:
      "Git history with fixed arguments: log (commits, optionally for a path), blame (a file's lines), or show (a commit's message and file list; with a file path, that file's patch). Paths are literal; secret-like paths are withheld.",
    *execute(input, c) {
      const seal = yield* reviewable(c.sessionID, input.seal);

      return yield* withBudgetFooter(
        seal,
        yield* history(seal, input),
        actorFromToolContext(c)
      );
    },
    files: (input) => [input.path],
    input: Schema.Struct({
      end: optional(positiveInt),
      kind: HistoryKindSchema,
      limit: optional(positiveInt.check(Schema.isLessThanOrEqualTo(200))),
      path: optional(RepoPath),
      rev: optional(str),
      seal: str,
      start: optional(positiveInt),
    }),
    name: "directorate_history",
  });
};

const coverageTool = (tool: ReadTool) => {
  tool({
    description:
      "Record a disposition with a reason for regions you did not read through directorate_diff: reviewed (an Auditor or Seat read it and you assessed it), skimmed, or skipped. Skimmed and skipped regions make the report partial and are listed under Outside Containment (Not Reviewed).",
    *execute(input, c, name) {
      return yield* (yield* ReviewDoor).mutate(
        yield* sealIdOf(input.seal, "door"),
        ToolCall.make({
          actor: actorFromToolContext(c),
          callers: "owner",
          tool: name,
        }),
        ({ seal }) =>
          Effect.gen(function* execute() {
            const unknown = input.regions.filter(
              (id) => !seal.regions.some((r) => r.id === id)
            );

            if (unknown.length) {
              return yield* new NotInSeal({
                message: `Unknown regions: ${unknown.join(", ")}`,
              });
            }

            const { seal: next, coerced } = dispose(
              seal,
              input.regions,
              input.disposition,
              input.note
            );

            const cov = coverageSummary(next);

            return {
              out: yield* withBudgetFooter(
                next,
                `Recorded ${input.disposition} for ${input.regions.length} regions.${coerced.length ? ` ${coerced.join(" ")} recorded as skimmed: nobody read them through directorate_diff.` : ""} Read ${cov.read}/${cov.total}.`
              ),
              seal: next === seal ? undefined : next,
            };
          })
      );
    },
    input: Schema.Struct({
      disposition: DispositionSchema,
      note: str.check(
        Schema.makeFilter(
          (s: string) =>
            s.trim().length > 0 ||
            "A disposition needs a note saying how it was assessed or why it was skipped."
        )
      ),
      regions: strArr,
      seal: str,
    }),
    name: "directorate_coverage",
  });
};

const mapTool = (tool: ReadTool) => {
  tool({
    description:
      "Query the sealed change's Change Map before reading a large change: every changed file ranked by risk (risk surfaces, public API, changed files that import it, size), each in exactly one cluster, with the import edges between changed files. Above a size threshold each cluster carries a summary distilled by stateless model queries outside any session; otherwise summaries are mechanical. With only the seal, returns the overview; pass cluster (C1, C2, …) for that cluster's files. It reads nothing for coverage: read the regions with directorate_diff.",
    *execute(input, c) {
      const seal = yield* reviewable(c.sessionID, input.seal);

      const map = yield* (yield* ChangeMaps).of(seal);

      return yield* withBudgetFooter(
        seal,
        renderChangeMap(map, input.cluster),
        actorFromToolContext(c)
      );
    },
    input: Schema.Struct({ cluster: optional(str), seal: str }),
    name: "directorate_map",
  });
};

export const readTools = (tool: ReadTool) => {
  mapTool(tool);
  diffTool(tool);
  fileTool(tool);
  filesTool(tool);
  grepTool(tool);
  historyTool(tool);
  coverageTool(tool);
};
