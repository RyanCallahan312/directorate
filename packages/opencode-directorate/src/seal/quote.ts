import { Result, Schema } from "effect";

import { Anchor, SIDE_NAMES } from "./region.ts";

/** An anchor or quote that does not tie to the sealed code. */
export class AnchorRejected extends Schema.TaggedError<
  AnchorRejected,
  { readonly brand: unique symbol }
>()("AnchorRejected", { message: Schema.String }) {}

const norm = (s: string) => s.replaceAll(/\s+/gu, " ").trim();
const longEnough = (line: string) => line.replaceAll(/\s/gu, "").length >= 8;

const matchingEnd = (
  quote: readonly string[],
  lines: readonly string[],
  i: number
) => {
  let j = i;
  let complete = false;

  for (const [k, part] of quote.entries()) {
    if (k > 0) {
      j += 1;

      while (j < lines.length && !norm(lines[j] ?? "")) {
        j += 1;
      }
    }

    const line = norm(lines[j] ?? "");

    if (line === part) {
      complete ||= longEnough(part);
    } else if (
      !(
        quote.length > 1 &&
        ((k === 0 && line.endsWith(part)) ||
          (k === quote.length - 1 && line.startsWith(part)))
      )
    ) {
      return;
    }
  }

  return complete ? j : undefined;
};

type RequestedAnchor = Pick<Anchor, "endLine" | "line" | "path" | "side">;

const rejected = (message: string) =>
  Result.fail(new AnchorRejected({ message }));

export const matchQuote = (
  anchor: RequestedAnchor,
  quote: string,
  lines: readonly string[]
) => {
  if (anchor.line < 1 || anchor.line > lines.length) {
    return rejected(
      `${anchor.path}:${anchor.line} is outside the file (${lines.length} lines).`
    );
  }

  const q = quote.split("\n").map(norm).filter(Boolean);
  const [first] = q;

  if (first === undefined) {
    return rejected("quote is empty; copy the exact code at the anchor.");
  }

  if (!q.some(longEnough)) {
    return rejected(
      "quote too short to identify the code; include at least one full line with 8 or more non-space characters."
    );
  }

  const base = anchor.line - 1;

  for (const d of [0, 1, -1, 2, -2, 3, -3]) {
    const i = base + d;

    if (i < 0 || i >= lines.length) {
      continue;
    }

    const j = matchingEnd(q, lines, i);

    if (j !== undefined) {
      return Result.succeed(
        Anchor.make({ ...anchor, endLine: j + 1, line: i + 1 })
      );
    }
  }

  const window = norm(
    lines.slice(Math.max(0, base - 3), base + q.length + 3).join("\n")
  );

  if (window.includes(norm(quote))) {
    return rejected(
      "quote is a fragment; copy at least one complete line of the code at the anchor."
    );
  }

  const hit = lines.findIndex((line) => norm(line).includes(first));

  return rejected(
    `quote not found at ${anchor.path}:${anchor.line} on the ${SIDE_NAMES[anchor.side]} side.${hit === -1 ? " It does not appear in the file." : ` Its first line appears at line ${hit + 1}.`} Re-read with directorate_read and anchor to the real code.`
  );
};
