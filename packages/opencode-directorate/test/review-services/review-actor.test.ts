import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import { Schema, Struct, Deferred, Effect, Fiber, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";

import { ReviewObservation } from "../../src/dispatch/dispatch.ts";
import {
  ClaimContested,
  MailroomTelemetry,
} from "../../src/platform/mailroom.ts";
import { reviewClaim } from "../../src/platform/platform.ts";
import { RecordCommit, Records } from "../../src/records/records.ts";
import { BackgroundWrite } from "../../src/seal/door.ts";
import { Seal } from "../../src/seal/record.ts";
import { ReviewDoor } from "../../src/seal/seal.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { fixture } from "./review-fixture.ts";

afterEach(verifyLogs);

test("the Review actor serves commands across normal, drain, and locked without auto-filing", async () => {
  const { id, layer, open } = fixture();

  await runPromise(
    Effect.gen(function* reviewWindow() {
      yield* open;
      const door = yield* ReviewDoor;
      const observation = yield* ReviewObservation;
      const store = yield* Records;
      yield* door.mutate(id, BackgroundWrite.make({}), () =>
        Effect.succeed({ out: undefined })
      );

      const collect = observation.states(id).pipe(
        Stream.filter((paths) =>
          paths.some((state) => state.startsWith("open.window."))
        ),
        Stream.map((paths) =>
          paths.find((state) => state.startsWith("open.window."))
        ),
        Stream.changes,
        Stream.take(3),
        Stream.runCollect
      );

      const phases = yield* collect.pipe(
        Effect.forkChild({ startImmediately: true })
      );

      yield* TestClock.adjust("11 minutes");

      assert.deepEqual(yield* Fiber.join(phases), [
        "open.window.normal",
        "open.window.drain",
        "open.window.locked",
      ]);
      assert.equal((yield* store.load(id)).reportedAt, undefined);
      assert.equal(
        yield* MailroomTelemetry.use((telemetry) => telemetry.deadLetters),
        0
      );
    }).pipe(
      Effect.provide(Layer.merge(layer(), TestClock.layer())),
      Effect.scoped
    )
  );
});

test("interrupting a transaction before commit leaves the old pair and the actor serves its next command", async () => {
  const { id, layer, open } = fixture();

  await runPromise(
    Effect.gen(function* cancellation() {
      const original = yield* open;
      const door = yield* ReviewDoor;
      const store = yield* Records;
      const entered = yield* Deferred.make<true>();

      const command = yield* door
        .mutate(id, BackgroundWrite.make({}), () =>
          Deferred.succeed(entered, true).pipe(Effect.andThen(Effect.never))
        )
        .pipe(Effect.forkChild);

      yield* Deferred.await(entered);
      yield* Fiber.interrupt(command);
      assert.equal((yield* store.load(id)).description, original.description);

      yield* door.mutate(id, BackgroundWrite.make({}), ({ seal }) =>
        Effect.succeed({
          out: undefined,
          seal: Seal.make(
            Struct.assign(seal, { description: "second command" })
          ),
        })
      );
      assert.equal((yield* store.load(id)).description, "second command");
      assert.equal(
        yield* MailroomTelemetry.use((telemetry) => telemetry.deadLetters),
        0
      );
    }).pipe(Effect.provide(layer()), Effect.scoped)
  );
});

test("a local Review restores an externally replaced seal before admitting the next command", async () => {
  const { id, layer, open } = fixture();

  await runPromise(
    Effect.gen(function* restoreExternal() {
      const original = yield* open;
      const revisions = yield* RecordCommit;
      const door = yield* ReviewDoor;
      const writer = BackgroundWrite.make({});
      const description = "replacement with a different persisted version";
      const seal = Seal.make(Struct.assign(original, { description }));
      const owner = original.ownerSession;
      assert.ok(owner);

      yield* door.mutate(id, writer, () => Effect.succeed({ out: undefined }));
      yield* revisions.commit(id, { out: undefined, seal });

      const seen = yield* door.mutate(id, writer, () =>
        door
          .sealFor(owner, id)
          .pipe(Effect.map((held) => ({ out: held.description })))
      );

      assert.equal(seen, description);

      assert.equal(
        yield* MailroomTelemetry.use((telemetry) => telemetry.deadLetters),
        0
      );
    }).pipe(Effect.provide(layer()), Effect.scoped)
  );
});

test("competing Review commands fail with ClaimContested before entering the transition", async () => {
  const { id, layer, open } = fixture();

  await runPromise(
    Effect.gen(function* contest() {
      const first = yield* Layer.build(layer());
      const second = yield* Layer.build(layer());
      const writer = BackgroundWrite.make({});

      yield* open.pipe(Effect.provide(first));
      yield* ReviewDoor.use((door) =>
        door.mutate(id, writer, () => Effect.succeed({ out: undefined }))
      ).pipe(Effect.provide(first));

      const error = yield* ReviewDoor.use((door) =>
        door.mutate(id, writer, () =>
          Effect.sync(() => {
            throw new Error("contender entered the transition");
          })
        )
      ).pipe(Effect.provide(second), Effect.flip);

      assert.ok(Schema.is(ClaimContested)(error));
      assert.equal(error.key, reviewClaim(id));
    }).pipe(Effect.scoped)
  );
});
