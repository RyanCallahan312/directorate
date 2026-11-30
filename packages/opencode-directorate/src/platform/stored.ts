import { Clock, Effect, Schema, SchemaIssue } from "effect";
import type { SchemaAST } from "effect";

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Time = Schema.DateTimeUtcFromString;

export const EpochMillis = Schema.Finite.pipe(Schema.brand("EpochMillis"));

export const currentEpochMillis = Clock.currentTimeMillis.pipe(
  Effect.map(EpochMillis.make)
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

export { failInvalidSchemaValue as invalid };
