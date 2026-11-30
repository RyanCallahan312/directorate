import { Schema } from "effect";

const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const decodeOxlintOutput = Schema.decodeUnknownSync(
  Schema.Struct({
    diagnostics: Schema.Array(
      Schema.Struct({
        code: Schema.String,
        filename: Schema.String,
        labels: Schema.NonEmptyArray(
          Schema.Struct({
            span: Schema.Struct({
              column: Position,
              line: Position,
              offset: Schema.Natural,
            }),
          })
        ),
        message: Schema.String,
      })
    ),
    number_of_files: Schema.Natural,
  })
);
