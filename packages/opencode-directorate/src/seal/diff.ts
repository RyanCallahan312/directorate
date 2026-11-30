// Directorate diff parsing: git's raw-and-patch output decoded into per-file pieces, assembled into the stored diff, and cut
// into review regions.
import { Effect, Schema } from "effect";

import { exclusionReason } from "../exclusions.ts";
import { ChangeCodeSchema, sha256 } from "../platform/platform.ts";
import { Count } from "../platform/stored.ts";
import { isDiffSectionHeader } from "./raw-diff.ts";
import type { Piece } from "./raw-diff.ts";
import { FileEntry, FileStatusSchema, Region } from "./region.ts";

const REGION_MAX_PATCH_LINES = 400;

/** A name as it appears in a header The Directorate writes; display only, since names are never read back from the text. */
export const shown = (p: string) =>
  [...p].some(
    (char) => char <= " " || char === "\u007F" || char === '"' || char === "\\"
  )
    ? JSON.stringify(p)
    : p;

/** A hunk header's line numbers: where its old and new sides start, or undefined when the line is not a hunk header. */
export const hunkHeader = (line: string) => {
  const groups = /^@@ -(?<old>\d+)(?:,\d+)? \+(?<new>\d+)(?:,\d+)? @@/u.exec(
    line
  )?.groups;

  return groups
    ? { newStart: Number(groups.new), oldStart: Number(groups.old) }
    : undefined;
};

/** What a line inside a hunk is: an added, removed, or context line, or anything else (such as `\ No newline at end of file`). */
const PatchLineSchema = Schema.Literals([
  "added",
  "removed",
  "context",
  "other",
]);

/** A hunk line's kind, by its first character. */
export const patchLine = (line: string) => {
  if (line.startsWith("+")) {
    return PatchLineSchema.make("added");
  }

  if (line.startsWith("-")) {
    return PatchLineSchema.make("removed");
  }

  return PatchLineSchema.make(line.startsWith(" ") ? "context" : "other");
};

/** A hunk line the new side has: added or context. */
export const onNewSide = Schema.is(PatchLineSchema.pick(["added", "context"]));

const isAdded = Schema.is(PatchLineSchema.pick(["added"]));

const isRemoved = Schema.is(PatchLineSchema.pick(["removed"]));

const isBinary = Schema.is(FileStatusSchema.pick(["binary"]));

/** A hunk line the old side has: removed or context. */
export const onOldSide = Schema.is(
  PatchLineSchema.pick(["removed", "context"])
);

/** A hunk of the assembled diff: where its new-side lines start, and where it sits in the diff text. */
class Hunk extends Schema.Class<Hunk, { readonly brand: unique symbol }>(
  "directorate/Hunk"
)({
  newStart: Count,
  patchEnd: Count,
  patchStart: Count,
  /** The line of this hunk's own `diff --git` header: a typechange's second section has its own. */
  sectionStart: Count,
}) {
  get bodyStarts() {
    return this.patchStart + 1;
  }

  newSideSpan(nextNewLine: number, newLines: number) {
    return newLines
      ? { newEnd: nextNewLine + newLines - 1, newStart: nextNewLine }
      : { newEnd: this.newStart, newStart: this.newStart };
  }
}

/** A file of the assembled diff: its entry's fields, and where it and its hunks sit in the diff text. */
class ParsedFile extends Schema.Class<
  ParsedFile,
  { readonly brand: unique symbol }
>("directorate/ParsedFile")({
  ...FileEntry.fields,
  hunks: Schema.Array(Hunk),
  patchEnd: Count,
  patchStart: Count,
}) {
  /** The file as the seal stores it. */
  get entry() {
    return FileEntry.make({
      added: this.added,
      excluded: this.excluded,
      oldPath: this.oldPath,
      path: this.path,
      removed: this.removed,
      status: this.status,
    });
  }

  sectionBodyStarts(hunk: Hunk) {
    return (
      this.hunks.find((h) => h.sectionStart === hunk.sectionStart)
        ?.patchStart ?? hunk.patchStart
    );
  }

  get isReviewable() {
    return !isBinary(this.status) && !this.excluded;
  }
}

const isChangeCode = Schema.is(ChangeCodeSchema);

const isModified = Schema.is(FileStatusSchema.pick(["modified"]));

/** A hunk whose end is not known yet: where it starts, and the mark after its header, where the next one begins. */
const OpenHunkSchema = Schema.Struct({
  newStart: Hunk.fields.newStart,
  patchStart: Hunk.fields.patchStart,
  sectionStart: Hunk.fields.sectionStart,
});

const STATUS = Schema.Record(ChangeCodeSchema, FileStatusSchema).make({
  A: "added",
  C: "added",
  D: "deleted",
  M: "modified",
  R: "renamed",
  T: "modified",
});

/** A raw record's status; any other letter reads as modified. */
const rawStatusOrModified = (code: string) =>
  isChangeCode(code) ? STATUS[code] : "modified";

const isHunkMarker = (line: string) => line.startsWith("@@");

class OriginalPatchStats extends Schema.Class<
  OriginalPatchStats,
  { readonly brand: unique symbol }
>("directorate/OriginalPatchStats")({
  added: Count,
  binary: Schema.Boolean,
  hasHunks: Schema.Boolean,
  removed: Count,
}) {
  statusFor(code: string) {
    const status = this.binary ? "binary" : rawStatusOrModified(code);

    return isModified(status) && !this.hasHunks ? "mode" : status;
  }

  withheldReason(piece: Piece) {
    return (
      exclusionReason(piece.path) ??
      (piece.oldPath ? exclusionReason(piece.oldPath) : undefined) ??
      (this.binary ? "binary" : undefined)
    );
  }
}

const measureOriginalPatch = (lines: readonly string[]) => {
  let added = 0;
  let removed = 0;
  let binary = false;
  let hasHunks = false;
  let inHunk = false;

  for (const line of lines) {
    if (isDiffSectionHeader(line)) {
      inHunk = false;
    } else if (isHunkMarker(line)) {
      inHunk = true;
      hasHunks = true;
    } else if (inHunk) {
      const kind = patchLine(line);
      added += Number(isAdded(kind));
      removed += Number(isRemoved(kind));
    } else if (
      line.startsWith("Binary files ") ||
      line === "GIT binary patch"
    ) {
      binary = true;
    }
  }

  return OriginalPatchStats.make({ added, binary, hasHunks, removed });
};

const appendKeptPatch = (out: string[], kept: readonly string[]) => {
  const patchStart = out.length + 1;
  const hunks: Hunk[] = [];
  let open: typeof OpenHunkSchema.Type | undefined;
  let sectionStart = patchStart;

  for (const line of kept) {
    const patchLineNumber = out.push(line);
    const section = isDiffSectionHeader(line);
    const hunk = isHunkMarker(line);

    if (!section && !hunk) {
      continue;
    }

    if (open) {
      hunks.push(Hunk.make({ ...open, patchEnd: patchLineNumber - 1 }));
      open = undefined;
    }

    if (section) {
      sectionStart = patchLineNumber;
    }

    if (hunk) {
      open = {
        newStart: hunkHeader(line)?.newStart ?? 0,
        patchStart: patchLineNumber,
        sectionStart,
      };
    }
  }

  const patchEnd = out.length;

  if (open) {
    hunks.push(Hunk.make({ ...open, patchEnd }));
  }

  return { hunks, patchEnd, patchStart };
};

const keptPatchLines = (piece: Piece, withheld: string | undefined) =>
  withheld
    ? [
        `diff --git ${shown(`a/${piece.oldPath ?? piece.path}`)} ${shown(`b/${piece.path}`)}`,
        `# directorate: content withheld (${withheld})`,
      ]
    : piece.lines;

const assemblePiece = (out: string[], piece: Piece) => {
  const stats = measureOriginalPatch(piece.lines);
  const excluded = stats.withheldReason(piece);

  return ParsedFile.make({
    ...appendKeptPatch(out, keptPatchLines(piece, excluded)),
    added: stats.added,
    excluded,
    oldPath: piece.oldPath,
    path: piece.path,
    removed: stats.removed,
    status: stats.statusFor(piece.code),
  });
};

/** The stored diff text and its files, with line offsets: withheld and binary files as stubs, the rest verbatim. */
export const assemblePatch = (pieces: readonly Piece[]) => {
  const out: string[] = [];
  const files = pieces.map((piece) => assemblePiece(out, piece));

  return { files, text: out.length ? `${out.join("\n")}\n` : "" };
};

/** A hunk whose end is not known yet: where it starts, and the mark after its header, where the next one begins. */
const LegacyOpenHunkSchema = Schema.Struct({
  newStart: Count,
  next: Count,
  patchStart: Count,
  sectionStart: Count,
});

const patchStats = (lines: readonly string[]) => {
  let added = 0;
  let removed = 0;
  let binary = false;
  let hunks = 0;
  let inHunk = false;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
    } else if (line.startsWith("@@")) {
      inHunk = true;
      hunks += 1;
    } else if (inHunk) {
      const kind = patchLine(line);
      added += Number(isAdded(kind));
      removed += Number(isRemoved(kind));
    } else if (
      line.startsWith("Binary files ") ||
      line === "GIT binary patch"
    ) {
      binary = true;
    }
  }

  return { added, binary, hunks, removed };
};

/** The stored diff text and its files, with line offsets: withheld and binary files as stubs, the rest verbatim. */
export const assemble = (pieces: readonly Piece[]) => {
  const out: string[] = [];

  const files = pieces.map((piece) => {
    // Counted on git's patch, not on what is kept: an excluded file keeps only a stub, but a content change is not a mode change.
    const {
      added,
      binary,
      hunks: changedHunks,
      removed,
    } = patchStats(piece.lines);

    const excluded =
      exclusionReason(piece.path) ??
      (piece.oldPath ? exclusionReason(piece.oldPath) : undefined) ??
      (binary ? "binary" : undefined);

    const kept = excluded
      ? [
          `diff --git ${shown(`a/${piece.oldPath ?? piece.path}`)} ${shown(`b/${piece.path}`)}`,
          `# directorate: content withheld (${excluded})`,
        ]
      : piece.lines;

    const patchStart = out.length + 1;
    // Section and hunk headers, by line number; each hunk ends just before the next one.
    const marks: number[] = [];

    const opened = Array.of<typeof LegacyOpenHunkSchema.Type>();

    let sectionStart = patchStart;

    for (const line of kept) {
      const n = out.push(line);

      if (!line.startsWith("diff --git ") && !line.startsWith("@@")) {
        continue;
      }

      marks.push(n);

      if (line.startsWith("diff --git ")) {
        sectionStart = n;
      }

      if (line.startsWith("@@")) {
        opened.push({
          newStart: hunkHeader(line)?.newStart ?? 0,
          next: marks.length,
          patchStart: n,
          sectionStart,
        });
      }
    }

    const patchEnd = out.length;

    const hunks = opened.map(({ next, ...h }) =>
      Hunk.make({ ...h, patchEnd: (marks[next] ?? patchEnd + 1) - 1 })
    );

    const status = binary ? "binary" : rawStatusOrModified(piece.code);

    return ParsedFile.make({
      added,
      excluded,
      hunks,
      oldPath: piece.oldPath,
      patchEnd,
      patchStart,
      path: piece.path,
      removed,
      status: isModified(status) && !changedHunks ? "mode" : status,
    });
  });

  return { files, text: out.length ? `${out.join("\n")}\n` : "" };
};

/** Regions of at most REGION_MAX_PATCH_LINES patch lines per hunk; withheld and binary files have none. */
export const buildRegions = Effect.fn("Directorate.buildRegions")(
  function* buildRegions(files: readonly ParsedFile[], text: string) {
    const lines = text.split("\n");
    const regions: Region[] = [];
    let k = 0;

    for (const f of files) {
      if (isBinary(f.status) || f.excluded) {
        continue;
      }

      // A section's header as the reviewer sees it, without index IDs: a mode change alters the key, a re-hash does not.
      const headerOf = (start: number, end: number) =>
        lines
          .slice(start - 1, end - 1)
          .filter((line) => !line.startsWith("index "))
          .join("\n");

      const key = (header: string, start: number, end: number, hunk = "") =>
        sha256(`${header}\0${hunk}\0${lines.slice(start - 1, end).join("\n")}`);

      if (!f.hunks.length) {
        regions.push(
          Region.make({
            file: f.path,
            id: `R${(k += 1)}`,
            key: yield* key(
              headerOf(f.patchStart, f.patchEnd + 1),
              f.patchStart,
              f.patchEnd
            ),
            newEnd: 0,
            newStart: 0,
            patchEnd: f.patchEnd,
            patchStart: f.patchStart,
            readBy: [],
          })
        );
        continue;
      }

      for (const h of f.hunks) {
        const hunkLine = lines[h.patchStart - 1] ?? "";

        // The section's prologue only, up to its first hunk: editing an earlier hunk leaves later hunks' keys alone.
        const first = f.hunks.find((x) => x.sectionStart === h.sectionStart);

        const header = headerOf(
          h.sectionStart,
          first?.patchStart ?? h.patchStart
        );

        let oldLine = hunkHeader(hunkLine)?.oldStart ?? 0;
        let next = h.newStart;

        for (
          let s = h.patchStart;
          s <= h.patchEnd;
          s += REGION_MAX_PATCH_LINES
        ) {
          const e = Math.min(h.patchEnd, s + REGION_MAX_PATCH_LINES - 1);
          const body = lines.slice(Math.max(s, h.patchStart + 1) - 1, e);

          // New-side lines in this chunk (the @@ line is not one); a removal-only chunk anchors at the hunk start.
          const kinds = body.map(patchLine);
          const count = kinds.filter(onNewSide).length;
          const oldCount = kinds.filter(onOldSide).length;

          regions.push(
            Region.make({
              file: f.path,
              hunkStart: h.patchStart,
              id: `R${(k += 1)}`,
              key: yield* key(header, s, e, hunkLine),
              newEnd: count ? next + count - 1 : h.newStart,
              newLine: next,
              newStart: count ? next : h.newStart,
              oldLine,
              patchEnd: e,
              patchStart: s,
              readBy: [],
              sectionStart: h.sectionStart,
            })
          );
          next += count;
          oldLine += oldCount;
        }
      }
    }

    return regions;
  }
);

class PatchBody extends Schema.Class<
  PatchBody,
  { readonly brand: unique symbol }
>("directorate/PatchBody")({ lines: Schema.Array(Schema.String) }) {
  headerWithoutIndex(start: number, bodyStarts: number) {
    return this.lines
      .slice(start - 1, bodyStarts - 1)
      .filter((line) => !line.startsWith("index "))
      .join("\n");
  }

  regionKey(header: string, start: number, end: number, hunk: string) {
    return sha256(
      `${header}\0${hunk}\0${this.lines.slice(start - 1, end).join("\n")}`
    );
  }
}

const appendHunkRegions = Effect.fnUntraced(function* appendHunkRegions(
  patch: PatchBody,
  file: ParsedFile,
  hunk: Hunk,
  regions: Region[]
) {
  const hunkLine = patch.lines[hunk.patchStart - 1] ?? "";

  const header = patch.headerWithoutIndex(
    hunk.sectionStart,
    file.sectionBodyStarts(hunk)
  );

  let oldLine = hunkHeader(hunkLine)?.oldStart ?? 0;
  let newLine = hunk.newStart;

  for (
    let { patchStart } = hunk;
    patchStart <= hunk.patchEnd;
    patchStart += REGION_MAX_PATCH_LINES
  ) {
    const patchEnd = Math.min(
      hunk.patchEnd,
      patchStart + REGION_MAX_PATCH_LINES - 1
    );

    const body = patch.lines.slice(
      Math.max(patchStart, hunk.bodyStarts) - 1,
      patchEnd
    );

    const kinds = body.map(patchLine);
    const newLines = kinds.filter(onNewSide).length;
    const oldLines = kinds.filter(onOldSide).length;

    regions.push(
      Region.make({
        file: file.path,
        hunkStart: hunk.patchStart,
        id: `R${regions.length + 1}`,
        key: yield* patch.regionKey(header, patchStart, patchEnd, hunkLine),
        ...hunk.newSideSpan(newLine, newLines),
        newLine,
        oldLine,
        patchEnd,
        patchStart,
        readBy: [],
        sectionStart: hunk.sectionStart,
      })
    );
    newLine += newLines;
    oldLine += oldLines;
  }
});

export const buildPatchRegions = Effect.fn("Directorate.buildRegions")(
  function* buildPatchRegions(files: readonly ParsedFile[], text: string) {
    const patch = PatchBody.make({ lines: text.split("\n") });
    const regions: Region[] = [];

    for (const file of files) {
      if (!file.isReviewable) {
        continue;
      }

      if (!file.hunks.length) {
        regions.push(
          Region.make({
            file: file.path,
            id: `R${regions.length + 1}`,
            key: yield* patch.regionKey(
              patch.headerWithoutIndex(file.patchStart, file.patchEnd + 1),
              file.patchStart,
              file.patchEnd,
              ""
            ),
            newEnd: 0,
            newStart: 0,
            patchEnd: file.patchEnd,
            patchStart: file.patchStart,
            readBy: [],
          })
        );
        continue;
      }

      for (const hunk of file.hunks) {
        yield* appendHunkRegions(patch, file, hunk, regions);
      }
    }

    return regions;
  }
);
