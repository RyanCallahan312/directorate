import { Effect } from "effect";

import { exclusionReason } from "#exclusions.ts";
import {
  GitCommands,
  GitListing,
  IO_CONCURRENCY,
  sha256,
  Worktree,
} from "#platform/platform.ts";
import { decodeUtf8 } from "#platform/utf8.ts";
import { linesOf, looksBinary } from "#seal/content.ts";
import { FileEntry, Region } from "#seal/region.ts";
import type { FileStatusSchema } from "#seal/region.ts";

const FILE_REGION_LINES = 300;

const wholeFileRegions = (path: string, lines: readonly string[]) =>
  Effect.forEach(
    Array.from(
      { length: Math.ceil(lines.length / FILE_REGION_LINES) },
      (_, i) => i * FILE_REGION_LINES + 1
    ),
    (s) => {
      const end = Math.min(lines.length, s + FILE_REGION_LINES - 1);

      return sha256(
        `${path}\0${s}\0${lines.slice(s - 1, end).join("\n")}`
      ).pipe(
        Effect.map((key) => ({ file: path, key, newEnd: end, newStart: s }))
      );
    },
    { concurrency: 1 }
  );

const withoutRegions = (
  path: string,
  status: typeof FileStatusSchema.Type,
  excluded?: string
) => {
  const file = { added: 0, path, removed: 0, status };

  return {
    file: FileEntry.make(excluded === undefined ? file : { ...file, excluded }),
    regions: [],
  };
};

const captureFile = Effect.fnUntraced(function* captureFile(
  wt: typeof Worktree.Service,
  repo: string,
  path: string,
  changed: ReadonlySet<string>
) {
  const status = changed.has(path) ? "modified" : "unchanged";
  const excluded = exclusionReason(path);

  if (excluded) {
    return (yield* wt.present(repo, path))
      ? withoutRegions(path, status, excluded)
      : withoutRegions(path, "deleted");
  }

  const entry = yield* wt.entry(repo, path);
  const { buf } = entry;

  if (buf === undefined) {
    return withoutRegions(path, "deleted");
  }

  if (entry.isSubmodule || looksBinary(buf)) {
    return withoutRegions(
      path,
      status,
      entry.isSubmodule ? "submodule" : "binary"
    );
  }

  const lines = linesOf(decodeUtf8(buf));

  return {
    file: FileEntry.make({ added: lines.length, path, removed: 0, status }),
    regions: yield* wholeFileRegions(path, lines),
  };
});

export const captureWholeFiles = Effect.fn("Directorate.capturePaths")(
  function* captureWholeFiles(
    repo: string,
    scope: readonly string[] | undefined,
    changed: ReadonlySet<string>
  ) {
    const git = yield* GitCommands;
    const wt = yield* Worktree;

    const [tracked, extra] = yield* Effect.all(
      [
        git.run(repo, ["ls-files", "-z", "--", ...(scope ?? [])]),
        (yield* GitListing).untracked(repo, scope),
      ],
      { concurrency: 2 }
    );

    const names = [
      ...new Set([...tracked.split("\0").filter(Boolean), ...extra]),
    ].toSorted();

    const perFile = yield* Effect.forEach(
      names,
      (path) => captureFile(wt, repo, path, changed),
      { concurrency: IO_CONCURRENCY }
    );

    return {
      files: perFile.map((x) => x.file),
      regions: perFile
        .flatMap((x) => x.regions)
        .map((r, i) =>
          Region.make({
            ...r,
            id: `R${i + 1}`,
            patchEnd: 0,
            patchStart: 0,
            readBy: [],
          })
        ),
      text: "",
    };
  }
);
