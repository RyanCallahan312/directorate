import assert from "node:assert/strict";
import { inspect } from "node:util";

import { Arbitrary, Effect, Match } from "effect";

import { isDispatchPair } from "./ci/dispatch.ts";

/** Checks `property`; anything but `Passed` fails with the shrunk input and the token that replays it. */
const sequential = <A, E>(
  arbitrary: Arbitrary.Arbitrary<A>,
  property: (value: A) => boolean | Effect.Effect<boolean, E>,
  options?: Arbitrary.CheckOptions
) =>
  Arbitrary.checkEffect(arbitrary, property, options).pipe(
    Effect.map((result) =>
      Match.value(result).pipe(
        Match.tag("Passed", (passed) => passed),
        Match.tag("Falsified", (falsified) =>
          assert.fail(
            [
              Arbitrary.formatCheckFailure(falsified),
              `minimized: ${inspect(falsified.shrunkInput, { depth: 8 })}`,
              `replay: check(arbitrary, property, { replay: ${JSON.stringify(falsified.replay)} })`,
            ].join("\n")
          )
        ),
        Match.orElse((other) =>
          assert.fail(Arbitrary.formatCheckFailure(other) ?? other._tag)
        )
      )
    )
  );

export type Check = typeof sequential;

const dispatch = isDispatchPair()
  ? await import("./property-dispatch-pair.ts")
  : undefined;

export const check = dispatch?.pair(sequential) ?? sequential;
