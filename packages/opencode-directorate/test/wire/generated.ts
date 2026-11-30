import { Arbitrary, Effect, Schema } from "effect";

import { HandoverSchema } from "../../src/workflow/ship/actor.ts";
import { shipHandover, storedArbitraries } from "../arbitraries.ts";
import type { WireCase, WireFormat } from "./protocol.ts";

const sample = <S extends Schema.Codec<unknown, unknown, never, never>>(
  format: WireFormat,
  {
    arbitrary,
    schema,
  }: { readonly arbitrary: Arbitrary.Arbitrary<S["Type"]>; readonly schema: S },
  representation: "text" | "value"
) =>
  Arbitrary.sampleEffect(arbitrary, {
    count: 32,
    seed: `wire-v1:${format}`,
    // Effect's object generator won't sample optional fields below the required-field count.
    size: format === "ship" ? 24 : 10,
  }).pipe(
    Effect.flatMap((values) =>
      Effect.forEach(
        values,
        (value, i) =>
          Schema.encodeEffect(schema)(value).pipe(
            Effect.map((encoded): WireCase => ({
              format,
              id: `${format} generated ${i}`,
              text:
                representation === "text"
                  ? String(encoded)
                  : JSON.stringify(encoded),
            }))
          ),
        { concurrency: 1 }
      )
    )
  );

export const generated = Effect.all([
  sample("attach", storedArbitraries.attachIntent, "value"),
  sample("binding", storedArbitraries.bindingIntent, "text"),
  sample(
    "handover",
    { arbitrary: shipHandover, schema: HandoverSchema },
    "value"
  ),
  sample("ledger", storedArbitraries.ledger, "text"),
  sample("seal", storedArbitraries.seal, "text"),
  sample("settings", storedArbitraries.settings, "text"),
  sample("ship", storedArbitraries.ship, "value"),
]).pipe(Effect.map((groups) => groups.flat()));
