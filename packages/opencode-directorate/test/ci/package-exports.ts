import { Schema } from "effect";

export const decodePackageExports = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      exports: Schema.Record(
        Schema.String,
        Schema.String.check(Schema.isPattern(/^\.\//u))
      ),
    })
  )
);
