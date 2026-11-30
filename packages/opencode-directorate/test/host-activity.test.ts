// `activity` against a host that stamps its session records the way OpenCode projects them: an execution's start takes
// its event's millisecond, and each end lands strictly after the previous end, even within one millisecond. So after two
// ends and a new start in one millisecond, the record shows a start older than the last end while the session executes.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import type { Plugin } from "@opencode/plugin/effect";
import { Location } from "@opencode/schema/location";
import { Session } from "@opencode/schema/session";
import {
  Arbitrary,
  Cause,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { recover } from "../src/platform/error.ts";
import { sha256 } from "../src/platform/hash.ts";
import {
  hostSessionIdleAt,
  isHostSessionRunning,
  readHostSessionActivity,
} from "../src/platform/host-record.ts";
import {
  activity,
  idleAt,
  isIdle,
  locationKey,
  nodeLayer,
} from "../src/platform/platform.ts";
import { sortedFields } from "../src/platform/stored.ts";
import { decodeUtf8 } from "../src/platform/utf8.ts";
import {
  expectWarnings,
  runPromise,
  runPromiseExit,
  verifyLogs,
} from "./logs.ts";
import { check } from "./property.ts";

afterEach(verifyLogs);

const SESSION = Session.ID.make("ses_activity");

/** The session as the host records it, and whether this process is executing it. */
interface SessionRecord {
  busy?: number | undefined;
  executing: boolean;
  idle?: number | undefined;
  outcome?: "succeeded" | "failed";
}

const makeHost = Effect.gen(function* makeHost() {
  const record: SessionRecord = { executing: false };

  /** Signals each wait that finds the session executing; it then returns only once `release` is done. */
  const waiting = yield* Deferred.make<true>();
  let release = yield* Deferred.make<true>();

  const ctx = {
    session: {
      get: () =>
        Effect.sync(() => ({
          agent: "build",
          id: SESSION,
          location: { directory: "/test" },
          ...(record.outcome && { outcome: record.outcome }),
          time: {
            busy:
              record.busy === undefined
                ? undefined
                : DateTime.makeUnsafe(record.busy),
            idle:
              record.idle === undefined
                ? undefined
                : DateTime.makeUnsafe(record.idle),
          },
        })),
      // Returns at once unless the session is executing in this process.
      wait: () =>
        Effect.suspend(() =>
          record.executing
            ? Deferred.succeed(waiting, true).pipe(
                Effect.andThen(Deferred.await(release))
              )
            : Effect.void
        ),
    },
  };

  // SAFETY: `activity` touches only the session domain above.
  const host = Object.assign(Object.create(null) as Plugin.Context, ctx);

  return {
    /** An execution ends as `outcome` at `at`: past the previous end, even within one millisecond. */
    finish: (at: number, outcome: "succeeded" | "failed") => {
      record.idle = Math.max(
        at,
        record.idle === undefined ? at : record.idle + 1
      );
      record.outcome = outcome;
      record.executing = false;
    },
    host,
    /** The session's record as the host shows it now. */
    read: host.session.get({ sessionID: SESSION }),
    /** Lets every wait return, and later ones block again. */
    release: Effect.gen(function* releaseWaits() {
      yield* Deferred.succeed(release, true);
      release = yield* Deferred.make<true>();
    }),
    /** A restart leaves the last start with no end and nothing executing it. */
    restart: () => {
      record.executing = false;
    },
    stamps: (busy: number | undefined, idle?: number) => {
      record.busy = busy;
      record.idle = idle;
    },
    /** An execution starts at `at`: the record takes that millisecond. */
    start: (at: number) => {
      record.busy = at;
      record.executing = true;
    },
    waiting,
  };
});

type FakeHost = Effect.Success<typeof makeHost>;

const run = <A, E>(body: (fake: FakeHost) => Effect.Effect<A, E>) =>
  runPromise(
    makeHost.pipe(Effect.flatMap(body), Effect.provide(TestClock.layer()))
  );

/** `activity` on the session as read now, moving the test clock past the wait's timeout if it blocks. */
const observe = (fake: FakeHost) =>
  Effect.gen(function* observing() {
    const fiber = yield* Effect.forkChild(
      fake.read.pipe(Effect.flatMap((info) => activity(fake.host, info)))
    );

    yield* Effect.yieldNow;
    yield* TestClock.adjust("250 millis");

    return yield* Fiber.join(fiber);
  });

const T = 1_000_000;

test("a start within the millisecond of two ends is executing, not idle", () =>
  run((fake) =>
    Effect.gen(function* sameMillisecond() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);

      const info = yield* fake.read;

      // The record shows a start older than the last end, yet the session is executing.
      assert.ok(
        DateTime.toEpochMillis(info.time.busy ?? DateTime.makeUnsafe(0)) <
          DateTime.toEpochMillis(info.time.idle ?? DateTime.makeUnsafe(0))
      );

      const act = yield* observe(fake);

      assert.equal(act.state, "running");
      assert.ok(Option.isNone(idleAt(act)));
    })
  ));

test("a settled session is idle at its last end", () =>
  run((fake) =>
    Effect.gen(function* settled() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);
      fake.finish(T, "failed");

      const act = yield* observe(fake);

      assert.ok(isIdle(act.state));
      assert.deepEqual(idleAt(act), Option.some(T + 1));
      assert.equal(act.session.outcome, "failed");
    })
  ));

test("a session that settles during the wait is idle at its new end", () =>
  run((fake) =>
    Effect.gen(function* settlesDuringWait() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);

      const fiber = yield* Effect.forkChild(
        fake.read.pipe(Effect.flatMap((info) => activity(fake.host, info)))
      );

      const waited = yield* Effect.raceFirst(
        Deferred.await(fake.waiting),
        Fiber.await(fiber).pipe(Effect.as(false))
      );

      assert.ok(waited, "activity answered without asking the host");
      fake.finish(T + 5, "failed");
      yield* fake.release;

      const act = yield* Fiber.join(fiber);

      assert.ok(isIdle(act.state));
      assert.deepEqual(idleAt(act), Option.some(T + 5));
      assert.equal(act.session.outcome, "failed");
    })
  ));

test("a record read before a later turn ended answers with that turn's end", () =>
  run((fake) =>
    Effect.gen(function* staleRead() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);

      const before = yield* fake.read;

      fake.finish(T + 7, "failed");

      const act = yield* activity(fake.host, before);

      assert.ok(isIdle(act.state));
      assert.deepEqual(idleAt(act), Option.some(T + 7));
      assert.equal(act.session.outcome, "failed");
    })
  ));

test("a start a restart left with no end is orphaned", () =>
  run((fake) =>
    Effect.gen(function* orphaned() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T + 3);
      fake.restart();

      const act = yield* observe(fake);

      assert.equal(act.state, "orphaned");
    })
  ));

test("a start in the millisecond of its only end, left by a restart, reads as settled", () =>
  run((fake) =>
    Effect.gen(function* orphanedSameMillisecond() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);
      fake.restart();

      const act = yield* observe(fake);

      // Equal times on both reads: the host's record cannot tell this from a turn that ended, so it reads as idle.
      assert.ok(isIdle(act.state));
    })
  ));

test("a session executing with its start after its last end is running", () =>
  run((fake) =>
    Effect.gen(function* running() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T + 3);

      const act = yield* observe(fake);

      assert.equal(act.state, "running");
    })
  ));

test("location keys retain both the directory and the workspace without interpreting path text", () => {
  const directory = '/same/../same/quoted"directory';
  const decode = Schema.decodeUnknownSync(Location.Ref);
  const without = locationKey(decode({ directory }));
  assert.equal(without, JSON.stringify([directory, ""]));
  assert.equal(locationKey(decode({ directory })), without);
  const workspaceID = "wrk_example";
  const within = locationKey(decode({ directory, workspaceID }));
  assert.equal(within, JSON.stringify([directory, workspaceID]));
  assert.notEqual(within, without);
});

test("hook supervision warns on failures, but a mixed cause keeps just the interrupt reasons", async () => {
  expectWarnings(/\[directorate\] boundary: .*visible/u);

  await runPromise(Effect.die("visible").pipe(recover("boundary")));

  const interrupted = Cause.interrupt(42);

  const mixed = Cause.fromReasons([
    ...Cause.fail(new Error("would warn")).reasons,
    ...interrupted.reasons,
  ]);

  const exit = await runPromiseExit(
    Effect.failCause(mixed).pipe(recover("boundary"))
  );

  assert.ok(Exit.isFailure(exit));
  assert.deepEqual(exit.cause.reasons, interrupted.reasons);
});

test("sorting a stored struct preserves checked fields and omitted keys", () => {
  const counts = { z: Schema.Int };

  const fields = Schema.Struct(
    sortedFields({
      ...counts,
      a: Schema.optionalKey(Schema.String),
      m: Schema.Literal("mode"),
    })
  );

  const json = Schema.fromJsonString(fields);

  assert.equal(
    Schema.encodeSync(json)({ a: "a", m: "mode", z: 2 }),
    '{"a":"a","m":"mode","z":2}'
  );
  assert.equal(
    Schema.encodeSync(json)({ m: "mode", z: 2 }),
    '{"m":"mode","z":2}'
  );
  assert.throws(() => Schema.decodeSync(json)('{"m":"mode","z":2.5}'));
});

test("host UTF-8 preserves a BOM and replaces invalid bytes; hashes still use the exact input bytes", async () => {
  const input = Uint8Array.of(239, 187, 191, 255);
  assert.equal(decodeUtf8(input), "\uFEFF\uFFFD");
  assert.equal(
    await runPromise(sha256(input).pipe(Effect.provide(nodeLayer))),
    "3a65a09d5d0864601ff6a4d19cbc2538512174ddd5ee6877be8edab24a6b009b"
  );
});

const sampleStamp = Schema.optionalKey(Schema.Literals([-1, 0, 1, 2]));

const sampleActivity = Arbitrary.schema(
  Schema.Struct({
    before: sampleStamp,
    busy: sampleStamp,
    idle: sampleStamp,
  })
);

test("temporary equivalence: tagged host activity and legacy reader classify 10000 correlated records identically", () =>
  run((fake) =>
    check(
      sampleActivity,
      ({ before, busy, idle }) =>
        Effect.gen(function* compare() {
          fake.stamps(before);

          const prior = yield* fake.read;
          fake.stamps(busy, idle);

          const old = yield* activity(fake.host, prior);
          const next = yield* readHostSessionActivity(fake.host, prior);

          const end = Option.map(
            hostSessionIdleAt(next),
            DateTime.toEpochMillis
          );

          const unsettled = isHostSessionRunning(next) ? "running" : "orphaned";
          const state = Option.isSome(end) ? "idle" : unsettled;

          assert.equal(state, old.state);
          assert.deepEqual(end, idleAt(old));
          assert.deepEqual(next.session, old.session);

          return true;
        }),
      { runs: 10_000, seed: 20_261_130 }
    ).pipe(Effect.asVoid)
  ));
