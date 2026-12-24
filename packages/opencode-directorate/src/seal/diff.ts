import { Effect, Predicate, Schema } from "effect";

import { exclusionReason } from "#exclusions.ts";
import { ChangeCodeSchema, sha256 } from "#platform/platform.ts";
import { Count } from "#platform/stored.ts";
import { isDiffSectionHeader } from "#seal/raw-diff.ts";
import type { Piece } from "#seal/raw-diff.ts";
import { FileEntry, FileStatusSchema, Region } from "#seal/region.ts";

const REGION_MAX_PATCH_LINES = 400;

const quotePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));

export const shown = (path: string) => {
  for (const char of path) {
    if (char <= " " || char === "\u007F" || char === '"' || char === "\\") {
      return quotePath(path);
    }
  }

  return path;
};

export const hunkHeader = (line: string) => {
  const groups = /^@@ -(?<old>\d+)(?:,\d+)? \+(?<new>\d+)(?:,\d+)? @@/u.exec(
    line
  )?.groups;

  return groups
    ? { newStart: Number(groups["new"]), oldStart: Number(groups["old"]) }
    : undefined;
};

const PatchLineSchema = Schema.Literals([
  "added",
  "removed",
  "context",
  "other",
]);

export const patchLine = (line: string) => {
  if (line.startsWith("+")) {
    return PatchLineSchema.make("added");
  }

  if (line.startsWith("-")) {
    return PatchLineSchema.make("removed");
  }

  return PatchLineSchema.make(line.startsWith(" ") ? "context" : "other");
};

export const onNewSide = Schema.is(PatchLineSchema.pick(["added", "context"]));

const isAdded = Schema.is(PatchLineSchema.pick(["added"]));

const isRemoved = Schema.is(PatchLineSchema.pick(["removed"]));

const isBinary = Schema.is(FileStatusSchema.pick(["binary"]));

export const onOldSide = Schema.is(
  PatchLineSchema.pick(["removed", "context"])
);

class Hunk extends Schema.Class<Hunk, { readonly brand: unique symbol }>(
  "directorate/Hunk"
)({
  newStart: Count,
  patchEnd: Count,
  patchStart: Count,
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

class ParsedFile extends Schema.Class<
  ParsedFile,
  { readonly brand: unique symbol }
>("directorate/ParsedFile")({
  ...FileEntry.fields,
  hunks: Schema.Array(Hunk),
  patchEnd: Count,
  patchStart: Count,
}) {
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
    return (
      !isBinary(this.status) &&
      !(this.excluded !== undefined && this.excluded !== "")
    );
  }
}

const isChangeCode = Schema.is(ChangeCodeSchema);

const isModified = Schema.is(FileStatusSchema.pick(["modified"]));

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
      (piece.oldPath !== undefined && piece.oldPath !== ""
        ? exclusionReason(piece.oldPath)
        : undefined) ??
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
  withheld !== undefined && withheld !== ""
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

export const assemble = (pieces: readonly Piece[]) => {
  const lines: string[] = [];
  const files = pieces.map((piece) => assemblePiece(lines, piece));
  const kept: readonly string[] = lines;

  return {
    files,
    lines: kept,
    text: kept.length ? `${kept.join("\n")}\n` : "",
  };
};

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

export const buildRegions = Effect.fn("Directorate.buildRegions")(
  function* buildRegions(
    files: readonly ParsedFile[],
    input: string | readonly string[]
  ) {
    const lines = Predicate.isString(input) ? input.split("\n") : input;
    const patch = PatchBody.make({ lines });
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
