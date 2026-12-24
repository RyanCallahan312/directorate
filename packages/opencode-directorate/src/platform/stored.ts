import { Clock, Effect, Schema, SchemaIssue } from "effect";
import type { SchemaAST } from "effect";

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Time = Schema.DateTimeUtcFromString;

/** Any stored JSON object, for the migrators that rewrite only the keys they know. */
export const JsonObjectSchema = Schema.Record(Schema.String, Schema.Json);

/** A stored JSON object's text, parsed loosely; None when the text is not a JSON object. */
export const parseJsonObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(JsonObjectSchema)
);

export const EpochMillis = Schema.Finite.pipe(Schema.brand("EpochMillis"));

export const currentEpochMillis = Clock.currentTimeMillis.pipe(
  Effect.map((value: Parameters<typeof EpochMillis.make>[0]) =>
    EpochMillis.make(value)
  )
);

export const sortedFields = <const Fields extends Schema.Struct.Fields>(
  fields: Fields
) => {
  const sorted = { ...fields };

  const entries = Object.entries(sorted).toSorted(([a], [b]) =>
    a < b ? -1 : 1
  );

  for (const key of Reflect.ownKeys(sorted)) {
    Reflect.deleteProperty(sorted, key);
  }

  return Object.defineProperties(
    sorted,
    Object.fromEntries(
      entries.map(([key, value]) => [
        key,
        {
          configurable: true,
          enumerable: true,
          value,
          writable: true,
        },
      ])
    )
  );
};

export const failInvalidSchemaValue = (
  input: string,
  options: SchemaAST.ParseOptions,
  message: string
) => Effect.fail(new SchemaIssue.InvalidValue({ message }, input, options));
