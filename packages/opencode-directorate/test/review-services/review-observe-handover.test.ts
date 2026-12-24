import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import {
  Struct,
  Context,
  DateTime,
  Effect,
  Fiber,
  Layer,
  Queue,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";

import { ReviewObservation } from "../../src/dispatch/dispatch.ts";
import {
  ChangeBulletin,
  WriterClaims,
  reviewClaim,
} from "../../src/platform/platform.ts";
import {
  RecordCommit,
  Records,
  sameVersion,
} from "../../src/records/records.ts";
import { observeReviewWriter } from "../../src/review/observation.ts";
import { BackgroundWrite } from "../../src/seal/door.ts";
import { Seal } from "../../src/seal/record.ts";
import { ReviewDoor } from "../../src/seal/seal.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { checkpoints, sleepWitness } from "../sync.ts";
import { fixture } from "./review-fixture.ts";

afterEach(verifyLogs);

test("a remote observer sees committed updates and the final seal without taking the writer", async () => {
  const { id, layer, open } = fixture();

  await runPromise(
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
          seal: Seal.make(
            Struct.assign(seal, { description: "remote change" })
          ),
        })
      );
      assert.equal((yield* Queue.take(shown)).description, "remote change");
      assert.deepEqual(yield* holder, originalHolder);

      yield* writer.mutate(id, BackgroundWrite.make({}), ({ seal }) =>
        DateTime.now.pipe(
          Effect.map((reportedAt) => ({
            out: undefined,
            seal: Seal.make(Struct.assign(seal, { reportedAt })),
          }))
        )
      );
      assert.ok((yield* Queue.take(shown)).reportedAt);
      yield* Fiber.join(observer);
      assert.ok((yield* store.load(id)).reportedAt);
    }).pipe(Effect.scoped)
  );
});

test("remote observation suppresses equal decoded seals and still emits phase and content changes", async () => {
  const { id, layer, open } = fixture();

  await runPromise(
    Effect.gen(function* observeEquality() {
      yield* TestClock.setTime(Date.UTC(2026, 2, 3, 9));
      const sync = yield* checkpoints;
      const sleeps = yield* sleepWitness(sync.diagnostics);
      const changed = yield* sync.checkpoint("content emitted");
      const lockedProbe = yield* sync.checkpoint("deadline version probed");
      const services = yield* Layer.build(layer());
      const original = yield* open.pipe(Effect.provide(services));
      const records = Context.get(services, Records);
      const revisions = Context.get(services, RecordCommit);
      const bulletin = Context.get(services, ChangeBulletin);
      const version = yield* records.version(id);

      const observation = observeReviewWriter(
        {
          ...records,
          version: (sealId) =>
            records
              .version(sealId)
              .pipe(
                Effect.tap(() =>
                  DateTime.now.pipe(
                    Effect.flatMap((now) =>
                      original.window.phaseAt(now) === "locked"
                        ? lockedProbe.reach(true)
                        : Effect.void
                    )
                  )
                )
              ),
        },
        bulletin,
        { running: () => Effect.undefined, states: () => Stream.empty }
      );

      const equal = yield* records.load(id);
      assert.notEqual(equal, original);
      assert.deepEqual(equal, original);

      const observer = yield* observation.observe(id).pipe(
        Stream.tap(({ seal }) =>
          seal.description === "changed" ? changed.reach(true) : Effect.void
        ),
        Stream.runCollect,
        sleeps.provide,
        Effect.forkChild
      );

      const untilDrain =
        original.window.drainsAt - DateTime.toEpochMillis(original.createdAt);

      const untilLock =
        DateTime.toEpochMillis(original.deadline) - original.window.drainsAt;

      yield* sleeps.awaitArmed(untilDrain);

      const revised = yield* revisions.commit(id, {
        out: undefined,
        seal: equal,
      });

      assert.equal(sameVersion(version, revised), false);
      yield* bulletin.announce(reviewClaim(id));
      // A second arm at the same virtual instant follows the announced read.
      // The terminal collection tests emissions in the order the observer processed them.
      yield* sleeps.awaitArmed(untilDrain);
      yield* TestClock.adjust(untilDrain);
      yield* sleeps.awaitArmed(untilLock);
      yield* TestClock.adjust(untilLock);
      yield* lockedProbe.awaitBounded();

      const changedSeal = Seal.make(
        Struct.assign(equal, { description: "changed" })
      );

      yield* revisions.commit(id, { out: undefined, seal: changedSeal });
      yield* bulletin.announce(reviewClaim(id));
      yield* changed.awaitBounded();

      const filed = Seal.make(
        Struct.assign(changedSeal, { reportedAt: yield* DateTime.now })
      );

      yield* revisions.commit(id, { out: undefined, seal: filed });
      yield* bulletin.announce(reviewClaim(id));

      const seen = yield* sync.watchdog(
        "filed observation ended",
        Fiber.join(observer)
      );

      assert.deepEqual(
        seen.filter(({ phase }) => phase === "normal").map(({ seal }) => seal),
        [original],
        "equal decoded seal is suppressed at the same phase"
      );
      assert.deepEqual(
        seen.map(({ phase, seal }) => [phase, seal]),
        [
          ["normal", original],
          ["drain", original],
          ["locked", original],
          ["locked", changedSeal],
          ["locked", filed],
        ],
        "unchanged seal emits on both phase boundaries"
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );
});
