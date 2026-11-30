import { Effect, Option, Schema, SchemaTransformation } from "effect";

import { failInvalidSchemaValue } from "../platform/stored.ts";

const normalizeRelativePosixPath = (input: string) => {
  const trimmed = input.trim();
  const parts: string[] = [];

  if (trimmed.startsWith("/")) {
    return Option.none<string>();
  }

  for (const part of trimmed.split("/")) {
    if (part === "..") {
      if (parts.length === 0) {
        return Option.none<string>();
      }

      parts.pop();
    } else if (part !== "" && part !== ".") {
      parts.push(part);
    }
  }

  return Option.some(parts.join("/"));
};

export const RepoScope = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (input, options) =>
        Option.match(normalizeRelativePosixPath(input), {
          onNone: () =>
            failInvalidSchemaValue(
              input,
              options,
              `Path ${input} must be relative to the repository and stay inside it.`
            ),
          onSome: Effect.succeed,
        }),
      encode: Effect.succeed,
    })
  )
);

export const RepoPath = RepoScope.check(
  Schema.makeFilter(
    (p: string) => p !== "" || "Expected a file path, not the repository root."
  )
);

const BARE_LINE_REFERENCE = /^(?<path>.+?):(?<start>\d+)(?:-(?<end>\d+))?$/u;

export const LineRef = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Struct({ end: Schema.Int, path: Schema.String, start: Schema.Int }),
    SchemaTransformation.transformEffect({
      decode: (input, options) => {
        const m = BARE_LINE_REFERENCE.exec(input.trim());

        const path = m?.[1];

        if (!m || path === undefined) {
          return failInvalidSchemaValue(
            input,
            options,
            'use a bare path:line, path:start-end, or URL, with no side marker such as (old) and no prose; both sides are checked, and notes such as "none: searched …" go in trigger, brief, or rationale'
          );
        }

        const start = Number(m[2]);
        const end = Number(m[3] ?? m[2]);

        if (start < 1 || end < start) {
          return failInvalidSchemaValue(input, options, "invalid line range");
        }

        return Option.match(normalizeRelativePosixPath(path), {
          onNone: () =>
            failInvalidSchemaValue(
              input,
              options,
              `Path ${m[1]} must be relative to the repository and stay inside it.`
            ),
          onSome: (relative) =>
            relative
              ? Effect.succeed({ end, path: relative, start })
              : failInvalidSchemaValue(
                  input,
                  options,
                  "Expected a file path, not the repository root."
                ),
        });
      },
      encode: (r) =>
        Effect.succeed(
          r.start === r.end
            ? `${r.path}:${r.start}`
            : `${r.path}:${r.start}-${r.end}`
        ),
    })
  )
);
