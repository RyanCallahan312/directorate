import { Arbitrary, Effect, Schema } from "effect";

import { storedArbitraries } from "./bindings.ts";
import type { WireCase, WireFormat } from "./protocol.ts";

const sample = <S extends Schema.Codec<unknown, string>>(
  format: WireFormat,
  {
    arbitrary,
    schema,
  }: { readonly arbitrary: Arbitrary.Arbitrary<S["Type"]>; readonly schema: S }
) =>
  Arbitrary.sampleEffect(arbitrary, {
    count: 32,
    seed: `wire-v1:${format}`,
    // Effect's object generator won't sample optional fields below the required-field count.
    size: 10,
  }).pipe(
    Effect.flatMap((values) =>
      Effect.forEach(
        values,
        (value, i) =>
          Schema.encodeEffect(schema)(value).pipe(
            Effect.map((encoded): WireCase => ({
              format,
              id: `${format} generated ${i}`,
              text: encoded,
            }))
          ),
        { concurrency: 1 }
      )
    )
  );

export const generated = Effect.all(
  [
    sample("ledger", storedArbitraries.ledger),
    sample("seal", storedArbitraries.seal),
    sample("settings", storedArbitraries.settings),
  ],
  { concurrency: 1 }
).pipe(Effect.map((groups) => groups.flat()));
