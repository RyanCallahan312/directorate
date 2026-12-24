import { Effect, Schema } from "effect";

import { IO_CONCURRENCY } from "#platform/platform.ts";
import { CaptureArtifacts } from "#records/records.ts";
import { sealedFile } from "#seal/content.ts";
import { Shown } from "#seal/coverage.ts";
import { onNewSide, onOldSide, patchLine } from "#seal/diff.ts";
import { OutputPageBudget, pad, splitLong } from "#seal/page-budget.ts";
import type { Seal } from "#seal/record.ts";
import type { Reader, Region } from "#seal/region.ts";

const LoadedRegionSchema = Schema.Struct({
  body: Schema.Array(Schema.String),
  id: Schema.String,
  missing: Schema.optional(Schema.Boolean),
  offset: Schema.Finite,
  title: Schema.String,
});

type LoadedRegion = typeof LoadedRegionSchema.Type;

class RegionPageCursor extends Schema.Class<
  RegionPageCursor,
  { readonly brand: unique symbol }
>("directorate/RegionPageCursor")({
  firstRegion: Schema.Boolean,
  reported: Schema.Boolean,
}) {
  offsetFor(region: LoadedRegion, firstBodyOffset: number | undefined) {
    return this.firstRegion
      ? (firstBodyOffset ?? region.offset)
      : region.offset;
  }

  advance() {
    return this.firstRegion
      ? RegionPageCursor.make({ firstRegion: false, reported: this.reported })
      : this;
  }

  continuation(id: string, left: number, nextOffset: number) {
    return `[${id} continues: ${left} more lines; ${this.reported ? `call directorate_diff again with regions ["${id}"] and from ${nextOffset + 1}` : "call directorate_diff again"}]`;
  }
}

const unavailableRegion = (region: LoadedRegion, budget: OutputPageBudget) => {
  const note =
    "[content unavailable at the seal; not counted as read. Record a directorate_coverage disposition.]";

  return {
    budget: budget.charge([note]),
    shown: Shown.make({
      complete: false,
      id: region.id,
      missing: true,
      next: 0,
    }),
    text: `${region.title}\n${note}`,
  };
};

const fittingBody = (
  body: readonly string[],
  offset: number,
  budget: OutputPageBudget,
  forceFirstLine: boolean
) => {
  const lines: string[] = [];
  let nextOffset = offset;
  let remaining = budget;

  for (; nextOffset < body.length; nextOffset += 1) {
    const line = body[nextOffset] ?? "";

    if (!remaining.fits(line) && (!forceFirstLine || lines.length)) {
      break;
    }

    remaining = remaining.charge([line]);
    lines.push(line);
  }

  return { budget: remaining, lines, nextOffset };
};

const showRegion = (
  region: LoadedRegion,
  budget: OutputPageBudget,
  cursor: RegionPageCursor,
  firstBodyOffset: number | undefined
): ReturnType<typeof unavailableRegion> | undefined => {
  const heading = [region.title, ""];

  if (!cursor.firstRegion && budget.fittingPrefix(heading) < heading.length) {
    return undefined;
  }

  const afterHeading = budget.charge(heading);

  if (region.missing === true) {
    return unavailableRegion(region, afterHeading);
  }

  const offset = cursor.offsetFor(region, firstBodyOffset);

  const body = fittingBody(
    region.body,
    offset,
    afterHeading,
    cursor.firstRegion
  );

  if (!body.lines.length && !cursor.firstRegion) {
    return undefined;
  }

  const complete = body.nextOffset >= region.body.length;
  const title = `${region.title}${offset ? ` (continued from body line ${offset + 1})` : ""}`;

  const footer = complete
    ? ""
    : `\n${cursor.continuation(region.id, region.body.length - body.nextOffset, body.nextOffset)}`;

  return {
    budget: body.budget,
    shown: Shown.make({
      complete,
      id: region.id,
      next: complete ? 0 : body.nextOffset,
    }),
    text: `${title}\n${body.lines.join("\n")}${footer}`,
  };
};

export const pageRegions = (
  regions: readonly LoadedRegion[],
  start: number | undefined,
  reported: boolean
) => {
  const parts: string[] = [];
  const shown = Array.of<Shown>();
  let cursor = RegionPageCursor.make({ firstRegion: true, reported });
  let budget = OutputPageBudget.empty;

  for (const region of regions) {
    const item = showRegion(region, budget, cursor, start);

    if (!item) {
      break;
    }

    ({ budget } = item);
    parts.push(item.text);
    shown.push(item.shown);

    if (!item.shown.complete && !(item.shown.missing === true)) {
      break;
    }

    cursor = cursor.advance();
  }

  return { shown, text: parts.join("\n\n") };
};

const regionTitle = (r: Region, isHunk: boolean): string => {
  if (!isHunk) {
    return `### ${r.id} ${r.file} (metadata only)`;
  }

  const suffix = r.newEnd
    ? ` (new lines ${r.newStart}-${r.newEnd})`
    : " (removed lines only)";

  return `### ${r.id} ${r.file}${suffix}`;
};

const numberedHunkLines = (lines: readonly string[], r: Region) => {
  const body: string[] = [];
  let oldLine = r.oldLine ?? 0;
  let newLine = r.newLine ?? 0;

  for (let p = r.patchStart; p <= r.patchEnd; p += 1) {
    const line = lines[p - 1] ?? "";

    if (line.startsWith("@@")) {
      body.push(line);

      continue;
    }

    const kind = patchLine(line);
    const old = onOldSide(kind);
    const newSide = onNewSide(kind);

    const oldItems =
      old || newSide
        ? splitLong(
            `${pad(old ? oldLine : "")} ${pad(newSide ? newLine : "")} `,
            line
          )
        : [`${pad("")} ${pad("")} ${line}`];

    body.push(...oldItems);

    oldLine += Number(old);
    newLine += Number(newSide);
  }

  return body;
};

const patchSectionHeading = (lines: readonly string[], first: number) => {
  const body: string[] = [];

  for (let p = first; p <= lines.length; p += 1) {
    const l = lines[p - 1] ?? "";

    if (p > first && (l.startsWith("@@") || l.startsWith("diff --git "))) {
      break;
    }

    if (!l.startsWith("index ")) {
      body.push(...splitLong("", l));
    }
  }

  return body;
};

const regionBody = Effect.fnUntraced(function* regionBody(
  seal: Seal,
  r: Region,
  lines: readonly string[]
) {
  if (r.patchStart === 0) {
    const content = yield* sealedFile(seal, r.file);
    const title = `### ${r.id} ${r.file}:${r.newStart}-${r.newEnd} (whole file)`;

    if (content === undefined) {
      return { body: [], missing: true, title };
    }

    return {
      body: content
        .split("\n")
        .slice(r.newStart - 1, r.newEnd)
        .flatMap((l, i) => splitLong(`${pad(r.newStart + i)} `, l)),
      title,
    };
  }

  const sectionStart = r.sectionStart ?? r.patchStart;
  const isHunk = r.hunkStart !== undefined;
  const title = regionTitle(r, isHunk);
  const heading = patchSectionHeading(lines, sectionStart);

  return {
    body: isHunk ? [...heading, ...numberedHunkLines(lines, r)] : heading,
    title,
  };
});

/**
 * Reads the sealed patch once and returns a reader of region bodies, unpaged and free of any reader's offsets: the
 * excerpt a Change Map distills.
 */
export const regionExcerpts = Effect.fnUntraced(function* regionExcerpts(
  seal: Seal
) {
  const lines = (yield* (yield* CaptureArtifacts).readDiff(seal)).split("\n");

  return (regions: readonly Region[]) =>
    Effect.forEach(regions, (r) => regionBody(seal, r, lines), {
      concurrency: IO_CONCURRENCY,
    }).pipe(
      Effect.map((bodies) =>
        bodies.flatMap(({ body, title }) => [title, ...body]).join("\n")
      )
    );
});

export const renderRegions = Effect.fn("Directorate.renderRegions")(
  function* renderRegions(
    seal: Seal,
    regions: readonly Region[],
    reader: Reader,
    start?: number
  ) {
    const lines = (yield* (yield* CaptureArtifacts).readDiff(seal)).split("\n");

    const loaded = yield* Effect.forEach(
      regions,
      (r) =>
        regionBody(seal, r, lines).pipe(
          Effect.map(({ body, missing, title }) => ({
            body,
            id: r.id,
            missing,
            offset: r.offsets?.[reader.key] ?? 0,
            title,
          }))
        ),
      { concurrency: IO_CONCURRENCY }
    );

    return pageRegions(loaded, start, seal.reportedAt !== undefined);
  }
);
