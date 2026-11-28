// `activity` against a host that stamps its session records the way OpenCode projects them: an execution's start takes
// its event's millisecond, and each end lands strictly after the previous end, even within one millisecond. So after two
// ends and a new start in one millisecond, the record shows a start older than the last end while the session executes.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import type { Plugin } from "@opencode/plugin/effect";
import { Session } from "@opencode/schema/session";
import { DateTime, Deferred, Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";

import { activity, idleAt, isIdle } from "../src/platform/platform.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const SESSION = Session.ID.make("ses_activity");

/** The session as the host records it, and whether this process is executing it. */
interface SessionRecord {
  busy?: number;
  executing: boolean;
  idle?: number;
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
