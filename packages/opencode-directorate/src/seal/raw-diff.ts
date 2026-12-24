import {
  Array as Arr,
  Effect,
  Schema,
  SchemaGetter,
  SchemaTransformation,
} from "effect";
import type { SchemaAST } from "effect";

import { isRenameOrCopy, isTypechange } from "#platform/platform.ts";
import { failInvalidSchemaValue } from "#platform/stored.ts";

const PieceSchema = Schema.Struct({
  code: Schema.String,
  lines: Schema.Array(Schema.String),
  oldPath: Schema.optional(Schema.String),
  path: Schema.String,
});

const RawPathRecordSchema = PieceSchema.mapFields(
  ({ code, oldPath, path }) => ({
    code,
    oldPath,
    path,
  })
);

export type Piece = typeof PieceSchema.Type;

export const isDiffSectionHeader = (line: string) =>
  line.startsWith("diff --git ");

const sectionsRequired = (code: string) => (isTypechange(code) ? 2 : 1);

const readRawPaths = (
  fields: readonly string[],
  options: SchemaAST.ParseOptions
) => {
  const records = Array.of<typeof RawPathRecordSchema.Type>();
  let i = 0;
  let field = fields[i];

  while (field?.startsWith(":") === true) {
    const code = field.split(" ")[4]?.[0] ?? "M";
    const hasOldPath = isRenameOrCopy(code);
    const path = fields[i + (hasOldPath ? 2 : 1)];
    const oldPath = hasOldPath ? fields[i + 1] : undefined;

    if (
      !(path !== undefined && path !== "") ||
      (hasOldPath && !(oldPath !== undefined && oldPath !== ""))
    ) {
      return failInvalidSchemaValue(
        field,
        options,
        "git raw diff record is missing a path"
      );
    }

    records.push(
      oldPath !== undefined && oldPath !== ""
        ? { code, oldPath, path }
        : { code, path }
    );
    i += hasOldPath ? 3 : 2;
    field = fields[i];
  }

  return Effect.succeed(records);
};

const decodeGitPatch = Effect.fnUntraced(function* decodeGitPatch(
  output: string,
  options: SchemaAST.ParseOptions
) {
  const separator = output.indexOf("\0\0");
  const raw = separator === -1 ? output : output.slice(0, separator);
  const records = yield* readRawPaths(raw.split("\0"), options);

  const patch =
    separator === -1
      ? []
      : output
          .slice(separator + 2)
          .replace(/\n$/u, "")
          .split("\n");

  const sectionStarts = patch.flatMap((line, index) =>
    isDiffSectionHeader(line) ? [index] : []
  );

  const expected = records.reduce((n, r) => n + sectionsRequired(r.code), 0);

  if (sectionStarts.length !== expected) {
    return yield* failInvalidSchemaValue(
      output.slice(0, 200),
      options,
      `git listed ${expected} patch sections but wrote ${sectionStarts.length}`
    );
  }

  const [, pieces] = Arr.mapAccum(records, 0, (section, record) => {
    const next = section + sectionsRequired(record.code);

    return [
      next,
      {
        ...record,
        lines: patch.slice(
          sectionStarts[section],
          sectionStarts[next] ?? patch.length
        ),
      },
    ];
  });

  return pieces;
});

export const RawDiff = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Array(PieceSchema),
    SchemaTransformation.makeTransformation({
      decode: SchemaGetter.transformEffect<readonly Piece[], string>(
        decodeGitPatch
      ),
      encode: SchemaGetter.forbidden<string, readonly Piece[]>(
        () => "The Directorate never writes git's raw diff format"
      ),
    })
  )
);
