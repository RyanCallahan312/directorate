// Property checks run through Effect's `Arbitrary`. A check that does not pass fails the test, reporting the minimized
// input, its replay token, and the failure.
import assert from "node:assert/strict";
import { inspect } from "node:util";

import { Arbitrary, Effect, Match } from "effect";

/** Checks `property`; anything but `Passed` fails with the shrunk input and the token that replays it. */
export const check = <A, E>(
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
