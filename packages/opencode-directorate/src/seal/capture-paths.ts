import { Effect } from "effect";

import { exclusionReason } from "../exclusions.ts";
import {
  GitCommands,
  GitListing,
  IO_CONCURRENCY,
  sha256,
  Worktree,
} from "../platform/platform.ts";
import { decodeUtf8 } from "../platform/utf8.ts";
import { linesOf, looksBinary } from "./content.ts";
import { FileEntry, Region } from "./region.ts";

const FILE_REGION_LINES = 300;

/** Paths targets: every file in scope as whole-file regions, numbered in file order. Withheld files are never read. */
export const capturePaths = Effect.fn("Directorate.capturePaths")(
  function* capturePaths(
    top: string,
    scope: readonly string[] | undefined,
    changed: ReadonlySet<string>
  ) {
    const git = yield* GitCommands;
    const wt = yield* Worktree;

    const [tracked, extra] = yield* Effect.all(
      [
        git.run(top, ["ls-files", "-z", "--", ...(scope ?? [])]),
        (yield* GitListing).untracked(top, scope),
      ],
      { concurrency: 2 }
    );

    const names = [
      ...new Set([...tracked.split("\0").filter(Boolean), ...extra]),
    ].toSorted();

    const perFile = yield* Effect.forEach(
      names,
      Effect.fnUntraced(function* perFile(path) {
        const status = changed.has(path) ? "modified" : "unchanged";

        const deleted = {
          file: FileEntry.make({
            added: 0,
            path,
            removed: 0,
            status: "deleted",
          }),
          regions: [],
        };

        const excluded = exclusionReason(path);

        if (excluded) {
          return (yield* wt.present(top, path))
            ? {
                file: FileEntry.make({
                  added: 0,
                  excluded,
                  path,
                  removed: 0,
                  status,
                }),
                regions: [],
              }
            : deleted;
        }

        const live = yield* wt.entry(top, path);
        const { buf } = live;

        if (buf === undefined) {
          return deleted;
        }

        if (live.isSubmodule || looksBinary(buf)) {
          return {
            file: FileEntry.make({
              added: 0,
              excluded: live.isSubmodule ? "submodule" : "binary",
              path,
              removed: 0,
              status,
            }),
            regions: [],
          };
        }

        const text = decodeUtf8(buf);
        const lines = linesOf(text);
        const n = lines.length;

        // Numbered once every file's chunks are in, in path order.
        const regions = yield* Effect.forEach(
          Array.from(
            { length: Math.ceil(n / FILE_REGION_LINES) },
            (_, i) => i * FILE_REGION_LINES + 1
          ),
          (s) => {
            const end = Math.min(n, s + FILE_REGION_LINES - 1);

            return sha256(
              `${path}\0${s}\0${lines.slice(s - 1, end).join("\n")}`
            ).pipe(
              Effect.map((key) => ({
                file: path,
                key,
                newEnd: end,
                newStart: s,
              }))
            );
          }
        );

        return {
          file: FileEntry.make({ added: n, path, removed: 0, status }),
          regions,
        };
      }),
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
