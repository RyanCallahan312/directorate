import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Deferred, Effect, Exit, Fiber, Scope } from "effect";

import { keyedLock, processLock } from "../src/platform/keyed-lock.ts";
import type * as PermitsCopy from "../src/platform/mailroom/permits.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const run = <A, E>(effect: Effect.Effect<A, E>) => runPromise(effect);

/** A fresh evaluation of permits.ts, as a second module revision or a second plugin copy in the process loads it. */
const loadCopy = (copy: string): Promise<typeof PermitsCopy> =>
  import(`../src/platform/mailroom/permits.ts?copy=${copy}`);

let unique = 0;

/** A family no other test uses: the table is process-wide. */
const freshFamily = () => `test-${(unique += 1)}`;

test("starts from many sessions, finished, failed, or interrupted, leave the lock table empty", () =>
  run(
    Effect.gen(function* manySessions() {
      const lock = yield* keyedLock;
      const sessions = Array.from({ length: 20 }, (_, i) => `ses_${i}`);

      // Two starts per session at once, one of each pair failing.
      const exits = yield* Effect.forEach(
        sessions.flatMap((session) => [
          lock.withPermit(session, Effect.yieldNow.pipe(Effect.as(session))),
          lock.withPermit(session, Effect.fail(`refused ${session}`)),
        ]),
        Effect.exit,
        { concurrency: "unbounded" }
      );

      assert.equal(exits.filter(Exit.isSuccess).length, sessions.length);
      assert.equal(yield* lock.size, 0);

      // A holder interrupted mid-start, and a waiter interrupted while queued behind it.
      const entered = yield* Deferred.make<boolean>();

      const holder = yield* Effect.forkChild(
        lock.withPermit(
          "ses_0",
          Deferred.succeed(entered, true).pipe(Effect.andThen(Effect.never))
        )
      );

      yield* Deferred.await(entered);

      const waiter = yield* Effect.forkChild(
        lock.withPermit("ses_0", Effect.void)
      );

      yield* Effect.yieldNow;

      assert.equal(yield* lock.size, 1);

      yield* Fiber.interrupt(waiter);
      yield* Fiber.interrupt(holder);

      assert.equal(yield* lock.size, 0);
    })
  ));

test("one start at a time per session; other sessions do not wait", () =>
  run(
    Effect.gen(function* oneAtATime() {
      const lock = yield* keyedLock;
      const release = yield* Deferred.make<boolean>();
      const order: string[] = [];

      const first = yield* Effect.forkChild(
        lock.withPermit(
          "a",
          Effect.sync(() => order.push("a1")).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.sync(() => order.push("a1 done")))
          )
        )
      );

      yield* Effect.yieldNow;

      const second = yield* Effect.forkChild(
        lock.withPermit(
          "a",
          Effect.sync(() => order.push("a2"))
        )
      );

      yield* lock.withPermit(
        "b",
        Effect.sync(() => order.push("b"))
      );
      yield* Effect.yieldNow;

      assert.deepEqual(order, ["a1", "b"]);

      yield* Deferred.succeed(release, true);
      yield* Fiber.join(first);
      yield* Fiber.join(second);

      assert.deepEqual(order, ["a1", "b", "a1 done", "a2"]);
      assert.equal(yield* lock.size, 0);
    })
  ));

test("a process lock is shared by two activations and by two module copies: one holder per key, FIFO, others free", () =>
  run(
    Effect.gen(function* sharedAcrossCopies() {
      const family = freshFamily();
      const copy = yield* Effect.promise(() => loadCopy(family));
      // Two activations, one of them built from another copy of the module.
      const first = yield* processLock(family);
      const second = yield* copy.processLock(family);
      const release = yield* Deferred.make<boolean>();
      const entered = yield* Deferred.make<boolean>();
      const order: string[] = [];

      const holder = yield* Effect.forkChild(
        first.withPermit(
          "settings.json",
          Effect.sync(() => order.push("first")).pipe(
            Effect.andThen(Deferred.succeed(entered, true)),
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.sync(() => order.push("first done")))
          )
        )
      );

      yield* Deferred.await(entered);

      const waiter = yield* Effect.forkChild(
        second.withPermit(
          "settings.json",
          Effect.sync(() => order.push("second"))
        )
      );

      // Another key, and the same key of another family, do not wait.
      yield* second.withPermit(
        "other.json",
        Effect.sync(() => order.push("other"))
      );
      yield* (yield* processLock(freshFamily())).withPermit(
        "settings.json",
        Effect.sync(() => order.push("other family"))
      );
      yield* Effect.sleep("20 millis");

      assert.deepEqual(order, ["first", "other", "other family"]);
      assert.equal(yield* second.size, 1);

      yield* Deferred.succeed(release, true);
      yield* Fiber.join(holder);
      yield* Fiber.join(waiter);

      assert.deepEqual(order, [
        "first",
        "other",
        "other family",
        "first done",
        "second",
      ]);
      assert.equal(yield* first.size, 0);
    })
  ));

test("a process lock's waiter interrupted in line passes its turn on without letting the next in early", () =>
  run(
    Effect.gen(function* interruptedInLine() {
      const family = freshFamily();
      const lock = yield* processLock(family);
      const release = yield* Deferred.make<boolean>();
      const entered = yield* Deferred.make<boolean>();
      const order: string[] = [];

      const holder = yield* Effect.forkChild(
        lock.withPermit(
          "k",
          Deferred.succeed(entered, true).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.sync(() => order.push("holder done")))
          )
        )
      );

      yield* Deferred.await(entered);

      const cancelled = yield* Effect.forkChild(
        lock.withPermit(
          "k",
          Effect.sync(() => order.push("cancelled"))
        )
      );

      yield* Effect.yieldNow;
      yield* Fiber.interrupt(cancelled);

      // The fiber behind the interrupted one still waits for the holder.
      const third = yield* Effect.forkChild(
        lock.withPermit(
          "k",
          Effect.sync(() => order.push("third"))
        )
      );

      yield* Effect.sleep("20 millis");
      assert.deepEqual(order, []);

      yield* Deferred.succeed(release, true);
      yield* Fiber.join(holder);
      yield* Fiber.join(third);

      assert.deepEqual(order, ["holder done", "third"]);

      // A holder interrupted mid-body, failing bodies, and successes all leave the table empty.
      const exits = yield* Effect.forEach(
        ["a", "a", "b"],
        (key, i) =>
          lock
            .withPermit(key, i === 1 ? Effect.fail("refused") : Effect.void)
            .pipe(Effect.exit),
        { concurrency: "unbounded" }
      );

      assert.equal(exits.filter(Exit.isSuccess).length, 2);

      const stuck = yield* Effect.forkChild(lock.withPermit("k", Effect.never));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(stuck);

      assert.equal(yield* lock.size, 0);
    })
  ));

test("a process lock's holder killed mid-permit lets every waiter in, in order, and leaves no key behind", () =>
  run(
    Effect.gen(function* killedHolder() {
      const lock = yield* processLock(freshFamily());
      const entered = yield* Deferred.make<boolean>();
      const order: string[] = [];

      const holder = yield* Effect.forkChild(
        lock.withPermit(
          "k",
          Deferred.succeed(entered, true).pipe(Effect.andThen(Effect.never))
        )
      );

      yield* Deferred.await(entered);

      const waiters = yield* Effect.forEach(["first", "second"], (name) =>
        Effect.forkChild(
          lock.withPermit(
            "k",
            Effect.sync(() => order.push(name))
          )
        )
      );

      yield* Effect.sleep("20 millis");
      assert.deepEqual(order, [], "the waiters wait for the holder");

      // The holder's fiber is killed while it holds the permit: its release still runs.
      yield* Fiber.interrupt(holder);
      yield* Fiber.joinAll(waiters);

      assert.deepEqual(order, ["first", "second"]);
      assert.equal(yield* lock.size, 0);
    })
  ));

test("an activation that closes releases every permit its fibers hold or wait for", () =>
  run(
    Effect.gen(function* closingActivation() {
      const family = freshFamily();
      const lock = yield* processLock(family);
      const activation = yield* Scope.make();
      const entered = yield* Deferred.make<boolean>();

      // The activation's fibers: one holds a session's permit, one waits for it, one holds another session's.
      yield* lock
        .withPermit(
          "ses_a",
          Deferred.succeed(entered, true).pipe(Effect.andThen(Effect.never))
        )
        .pipe(Effect.forkIn(activation));
      yield* Deferred.await(entered);
      yield* lock
        .withPermit("ses_a", Effect.never)
        .pipe(Effect.forkIn(activation));
      yield* lock
        .withPermit("ses_b", Effect.never)
        .pipe(Effect.forkIn(activation));
      yield* Effect.sleep("20 millis");
      assert.equal(yield* lock.size, 2);

      yield* Scope.close(activation, Exit.void);
      assert.equal(yield* lock.size, 0);

      // Another activation's fiber gets the permit at once.
      const next = yield* processLock(family);
      assert.equal(
        yield* next.withPermit("ses_a", Effect.succeed("taken")),
        "taken"
      );
    })
  ));
