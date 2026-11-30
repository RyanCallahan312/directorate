import { Schema } from "effect";

import { Shown } from "./coverage.ts";
import { OutputPageBudget } from "./page-budget.ts";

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
) => {
  const heading = [region.title, ""];

  if (!cursor.firstRegion && budget.fittingPrefix(heading) < heading.length) {
    return;
  }

  const afterHeading = budget.charge(heading);

  if (region.missing) {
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
    return;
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

export const pageRegionBodies = (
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

    if (!item.shown.complete && !item.shown.missing) {
      break;
    }

    cursor = cursor.advance();
  }

  return { shown, text: parts.join("\n\n") };
};
