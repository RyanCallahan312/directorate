import {
  Array as Arr,
  Effect,
  Schema,
  SchemaGetter,
  SchemaTransformation,
} from "effect";

import { isRenameOrCopy, isTypechange } from "../platform/platform.ts";
import { invalid } from "../platform/stored.ts";

/** One file's part of a diff. Its names come from git's NUL-separated raw record (or ls-files), never from patch text. */
const PieceSchema = Schema.Struct({
  code: Schema.String,
  lines: Schema.Array(Schema.String),
  oldPath: Schema.optional(Schema.String),
  path: Schema.String,
});

export type Piece = typeof PieceSchema.Type;

/** Patch sections a raw record owns: a typechange (a file that became a symlink, or back) has two. */
const sectionsOf = (code: string) => (isTypechange(code) ? 2 : 1);

/**
 * `git diff --raw -z -p` as one piece per file, after OpenCode's own split (packages/core/src/vcs/patch.ts). The raw
 * records come first, NUL-separated and unquoted; after an empty field, the patch has one `diff --git` section per
 * record in the same order. Decoding fails when the two disagree. The Directorate never writes this format, so encoding is refused.
 */
export const RawDiff = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Array(PieceSchema),
    SchemaTransformation.makeTransformation({
      decode: SchemaGetter.transformEffect<readonly Piece[], string>(
        (out, options) => {
          const end = out.indexOf("\0\0");
          const fields = (end === -1 ? out : out.slice(0, end)).split("\0");
          const records: Omit<Piece, "lines">[] = [];

          let i = 0;
          let field = fields[i];

          while (field?.startsWith(":")) {
            const code = field.split(" ")[4]?.[0] ?? "M";
            const renamed = isRenameOrCopy(code);
            const path = fields[i + (renamed ? 2 : 1)];
            const oldPath = renamed ? fields[i + 1] : undefined;

            if (!path || (renamed && !oldPath)) {
              return invalid(
                field,
                options,
                "git raw diff record is missing a path"
              );
            }

            records.push(oldPath ? { code, oldPath, path } : { code, path });
            i += renamed ? 3 : 2;
            field = fields[i];
          }

          const patch =
            end === -1
              ? []
              : out
                  .slice(end + 2)
                  .replace(/\n$/u, "")
                  .split("\n");

          // Hunk lines start with a space, +, -, or \, so a line starting `diff --git ` is always a section header.
          const sections = patch.flatMap((line, index) =>
            line.startsWith("diff --git ") ? [index] : []
          );

          const expected = records.reduce((n, r) => n + sectionsOf(r.code), 0);

          if (sections.length !== expected) {
            return invalid(
              out.slice(0, 200),
              options,
              `git listed ${expected} patch sections but wrote ${sections.length}`
            );
          }

          // Each record takes the next sectionsOf(code) sections.
          const [, pieces] = Arr.mapAccum(records, 0, (k, r) => {
            const next = k + sectionsOf(r.code);

            return [
              next,
              {
                ...r,
                lines: patch.slice(sections[k], sections[next] ?? patch.length),
              },
            ];
          });

          return Effect.succeed(pieces);
        }
      ),
      encode: SchemaGetter.forbidden<string, readonly Piece[]>(
        () => "The Directorate never writes git's raw diff format"
      ),
    })
  )
);
