import { Schema } from "effect";

import { encodeUtf8 } from "../platform/utf8.ts";

export const OUTPUT_MAX_BYTES = 40 * 1024;
export const OUTPUT_MAX_LINES = 1500;
const SEGMENT_MAX_CHARS = 1000;

const lineBytes = (line: string) => encodeUtf8(line).byteLength + 1;

export class OutputPageBudget extends Schema.Class<
  OutputPageBudget,
  { readonly brand: unique symbol }
>("directorate/OutputPageBudget")({
  remainingBytes: Schema.Int,
  remainingLines: Schema.Int,
}) {
  static readonly empty = OutputPageBudget.make({
    remainingBytes: OUTPUT_MAX_BYTES,
    remainingLines: OUTPUT_MAX_LINES,
  });

  fits(line: string) {
    return lineBytes(line) <= this.remainingBytes && this.remainingLines > 0;
  }

  fittingPrefix(lines: readonly string[]) {
    let bytes = this.remainingBytes;
    let count = 0;

    for (const line of lines) {
      bytes -= lineBytes(line);

      if (bytes < 0 || count >= this.remainingLines) {
        break;
      }

      count += 1;
    }

    return count;
  }

  charge(lines: readonly string[]) {
    return OutputPageBudget.make({
      remainingBytes: lines.reduce(
        (bytes, line) => bytes - lineBytes(line),
        this.remainingBytes
      ),
      remainingLines: this.remainingLines - lines.length,
    });
  }
}

export const fitting = (lines: readonly string[]) =>
  OutputPageBudget.empty.fittingPrefix(lines);

export const clip = (line: string, max = SEGMENT_MAX_CHARS) =>
  line.length > max ? `${line.slice(0, max)} …` : line;

export const pad = (n: number | string) => String(n).padStart(5);

export const splitLong = (prefix: string, line: string): string[] => {
  if (line.length <= SEGMENT_MAX_CHARS) {
    return [`${prefix}${line}`];
  }

  const out = [`${prefix}${line.slice(0, SEGMENT_MAX_CHARS)}`];
  const cont = `${" ".repeat(Math.max(0, prefix.length - 2))}↪ `;

  for (let i = SEGMENT_MAX_CHARS; i < line.length; i += SEGMENT_MAX_CHARS) {
    out.push(`${cont}${line.slice(i, i + SEGMENT_MAX_CHARS)}`);
  }

  return out;
};
