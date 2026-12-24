import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import { Effect, Layer } from "effect";

import { PrepSessions } from "../../src/dispatch/prep.ts";
import { epilogue } from "../../src/review/epilogue.ts";
import { SessionMarkers } from "../../src/review/session-ports.ts";
import { bareSeal } from "../fixtures.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

test("the filing epilogue delegates to marker and child cleanup", async () => {
  const seal = bareSeal({});
  const closed = new Array<typeof seal>();
  const released = new Array<typeof seal>();

  const markers = Layer.mock(SessionMarkers, {
    close: (filed) =>
      Effect.sync(() => {
        closed.push(filed);
      }),
  });

  const prep = Layer.mock(PrepSessions, {
    release: (filed) =>
      Effect.sync(() => {
        released.push(filed);
      }),
    seeds: () => false,
  });

  await runPromise(
    epilogue(seal).pipe(Effect.provide(Layer.merge(markers, prep)))
  );
  assert.deepEqual(closed, [seal]);
  assert.deepEqual(released, [seal]);
});

test("a failing cleanup is logged without failing the filing epilogue", async () => {
  const seal = bareSeal({});

  const markers = Layer.mock(SessionMarkers, {
    close: () =>
      Effect.sync(() => {
        throw new Error("host gone");
      }),
  });

  expectWarnings(/closing the sessions of the filed \S+: [\s\S]*host gone/u);
  await runPromise(
    epilogue(seal).pipe(
      Effect.provide(
        Layer.merge(
          markers,
          Layer.mock(PrepSessions, {
            release: () => Effect.void,
            seeds: () => false,
          })
        )
      )
    )
  );
});
