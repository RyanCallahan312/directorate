import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import { Struct, Effect, Layer, Option, Stream } from "effect";

import { ReviewObservation } from "../../src/dispatch/dispatch.ts";
import { BackgroundWrite } from "../../src/seal/door.ts";
import { Seal } from "../../src/seal/record.ts";
import { ReviewDoor } from "../../src/seal/seal.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { fixture } from "./review-fixture.ts";

afterEach(verifyLogs);

test("a new bureau observes an unheld seal without adopting it, then rehydrates its committed state on demand", async () => {
  const { id, layer, open } = fixture();

  await runPromise(
    Effect.gen(function* restart() {
      yield* Effect.gen(function* firstActivation() {
        yield* open;
        yield* ReviewDoor.use((door) =>
          door.mutate(id, BackgroundWrite.make({}), ({ seal }) =>
            Effect.succeed({
              out: undefined,
              seal: Seal.make(
                Struct.assign(seal, { description: "last committed" })
              ),
            })
          )
        );
      }).pipe(Effect.provide(layer()));

      const second = yield* Layer.build(layer());
      yield* Effect.gen(function* secondActivation() {
        const observation = yield* ReviewObservation;
        const firstSeen = yield* Stream.runHead(observation.observe(id));
        assert.ok(Option.isSome(firstSeen));
        assert.equal(firstSeen.value.seal.description, "last committed");
        assert.ok(Option.isNone(yield* Stream.runHead(observation.states(id))));

        const description = yield* ReviewDoor.use((door) =>
          door.mutate(id, BackgroundWrite.make({}), ({ seal }) =>
            Effect.succeed({ out: seal.description })
          )
        );

        assert.equal(description, "last committed");
        assert.ok(Option.isSome(yield* Stream.runHead(observation.states(id))));
      }).pipe(Effect.provide(second));
    }).pipe(Effect.scoped)
  );
});
