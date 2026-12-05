import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import { Context, DateTime, Effect, Fiber, Layer, Queue, Stream } from "effect";

import { ReviewObservation } from "../../src/dispatch/dispatch.ts";
import { WriterClaims, reviewClaim } from "../../src/platform/platform.ts";
import { Records } from "../../src/records/records.ts";
import { BackgroundWrite } from "../../src/seal/door.ts";
import { Seal } from "../../src/seal/record.ts";
import { ReviewDoor } from "../../src/seal/seal.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { fixture } from "./review-fixture.ts";

afterEach(verifyLogs);

test("a remote observer sees committed updates and the final seal without taking the writer", () => {
  const { id, layer, open } = fixture();

  return runPromise(
    Effect.gen(function* observeCommits() {
      const first = yield* Layer.build(layer());
      const second = yield* Layer.build(layer());
      yield* open.pipe(Effect.provide(first));

      const writer = Context.get(first, ReviewDoor);
      const remote = Context.get(second, ReviewObservation);
      const store = Context.get(first, Records);
      const holder = Context.get(first, WriterClaims).holderOf(reviewClaim(id));
      yield* writer.mutate(id, BackgroundWrite.make({}), () =>
        Effect.succeed({ out: undefined })
      );
      const originalHolder = yield* holder;
      assert.ok(originalHolder);

      const shown = yield* Queue.unbounded<Seal>();

      const observer = yield* remote.observe(id).pipe(
        Stream.runForEach(({ seal }) => Queue.offer(shown, seal)),
        Effect.forkChild
      );

      yield* Queue.take(shown);

      yield* writer.mutate(id, BackgroundWrite.make({}), ({ seal }) =>
        Effect.succeed({
          out: undefined,
          seal: Seal.make({ ...seal, description: "remote change" }),
        })
      );
      assert.equal((yield* Queue.take(shown)).description, "remote change");
      assert.deepEqual(yield* holder, originalHolder);

      yield* writer.mutate(id, BackgroundWrite.make({}), ({ seal }) =>
        DateTime.now.pipe(
          Effect.map((reportedAt) => ({
            out: undefined,
            seal: Seal.make({ ...seal, reportedAt }),
          }))
        )
      );
      assert.ok((yield* Queue.take(shown)).reportedAt);
      yield* Fiber.join(observer);
      assert.ok((yield* store.load(id)).reportedAt);
    }).pipe(Effect.scoped)
  );
});
