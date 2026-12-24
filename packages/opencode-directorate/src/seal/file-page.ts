import { Effect } from "effect";

import { linesOf, outsideWorktreeScope, readable } from "#seal/content.ts";
import { OutputPageBudget, pad, splitLong } from "#seal/page-budget.ts";
import type { Seal } from "#seal/record.ts";
import { isBaseSide } from "#seal/region.ts";
import type { Side } from "#seal/region.ts";

const READ_MAX_LINES = 400;

const readSourceLabel = (
  seal: Seal,
  path: string,
  side: Side,
  live: boolean
): string => {
  if (live) {
    return "installed dependency on disk (not part of the sealed change)";
  }

  if (isBaseSide(side)) {
    return `base ${seal.baseLabel}`;
  }

  if (seal.pinsCommit) {
    return `head ${seal.headSha.slice(0, 10)}`;
  }

  if (outsideWorktreeScope(seal, path)) {
    return `base ${seal.baseSha.slice(0, 10)} (outside the sealed scope; ${seal.pinsIndex ? "index" : "working tree"} not captured)`;
  }

  return seal.pinsIndex ? "sealed index" : "sealed post-image";
};

const firstLinePreview = (
  lineNumber: number,
  source: string,
  segments: readonly string[]
) => {
  const displayed = segments.reduce((count, line) => count + line.length, 0);

  return `\n[line ${lineNumber} is ${source.length} characters; only the first ${displayed} are shown. Its changed parts are in directorate_diff.]`;
};

const readBodyPage = (
  all: readonly string[],
  first: number,
  requestedEnd: number | undefined
) => {
  const end = Math.min(
    all.length,
    requestedEnd ?? first + READ_MAX_LINES - 1,
    first + READ_MAX_LINES - 1
  );

  const out: string[] = [];
  let budget = OutputPageBudget.empty;
  let last = first - 1;
  let cut = "";

  for (let i = first; i <= end; i += 1) {
    const line = all[i - 1] ?? "";
    const segments = splitLong(`${pad(i)} `, line);
    const fit = budget.fittingPrefix(segments);

    if (fit < segments.length) {
      if (!out.length) {
        const part = segments.slice(0, fit);

        out.push(...part);
        cut = firstLinePreview(i, line, part);
        last = i;
      }

      break;
    }

    budget = budget.charge(segments);
    out.push(...segments);
    last = i;
  }

  return { cut, last, out };
};

export const readLines = Effect.fn("Directorate.readLines")(function* readLines(
  seal: Seal,
  path: string,
  side: Side,
  start?: number,
  end?: number
) {
  const r = yield* readable(seal, path, side);
  const all = linesOf(r.content);
  const first = Math.max(1, start ?? 1);
  const { cut, last, out } = readBodyPage(all, first, end);
  const src = readSourceLabel(seal, path, side, r.live);

  return `${path}:${first}-${last} of ${all.length} · ${src}\n${out.join("\n")}${cut}${last < all.length ? `\n… ${all.length - last} more lines (pass start: ${last + 1})` : ""}`;
});
