import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import {
  Cause,
  ConfigProvider,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Stream,
} from "effect";

import { platformLayer } from "../src/index.ts";
import { Host, reviewClaim, WriterStopped } from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { bureauLayer, ReviewBureau } from "../src/workflow/review/review.ts";
import { makeHost } from "./dispatch-property-support.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const ID = SealIdSchema.make("directorate-20260101000000-ca970e");

const opened = {
  ledger: emptyLedger,
  out: "first capture",
  seal: bareSeal({ deadline: DateTime.makeUnsafe("2099-01-01"), id: ID }),
};

const withCapture = <A, E>(
  check: (
    bureau: ReviewBureau["Service"],
    records: Records["Service"]
  ) => Effect.Effect<A, E>,
  interceptCommit?: (
    records: Records["Service"]
  ) => Records["Service"]["commit"]
) =>
  runPromise(
    Effect.acquireUseRelease(
      Effect.sync(() => mkdtempSync(path.join(tmpdir(), "capture-cut-"))),
      (root) =>
        Effect.gen(function* captureScope() {
          const platform = yield* Layer.build(
            platformLayer.pipe(
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: root })
                )
              )
            )
          );

          const records = Context.get(platform, Records);
          const { host } = yield* makeHost;

          const input = platform.pipe(
            Context.add(Host, host),
            Context.add(Records, {
              ...records,
              commit: interceptCommit?.(records) ?? records.commit,
            })
          );

          const review = yield* Layer.build(
            bureauLayer.pipe(Layer.provide(Layer.succeedContext(input)))
          );

          return yield* check(Context.get(review, ReviewBureau), records);
        }).pipe(Effect.scoped),
      (root) =>
        Effect.sync(() => rmSync(root, { force: true, recursive: true }))
    )
  );

test("an explicit capture latch cancels the uncommitted attempt but still answers its waiter", () =>
  withCapture((bureau, records) =>
    Effect.gen(function* cancelAttempt() {
      const attemptStarted = yield* Deferred.make<true>();
      const cancel = yield* Deferred.make<true>();

      const waiter = yield* bureau
        .capture(
          ID,
          Deferred.succeed(attemptStarted, true).pipe(
            Effect.andThen(Effect.never)
          ),
          cancel
        )
        .pipe(Effect.forkChild);

      yield* Deferred.await(attemptStarted);
      yield* Deferred.succeed(cancel, true);
      const error = yield* Fiber.join(waiter).pipe(Effect.flip);
      assert.equal(error._tag, "CaptureCancelled");
      assert.equal(existsSync(path.join(records.root, ID)), false);
    })
  ));

test("capture keeps its pair commit and reply after the explicit latch trips inside commit", () => {
  const committing = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();

  return withCapture(
    (bureau, records) =>
      Effect.gen(function* cancelDuringCommit() {
        const cancel = yield* Deferred.make<true>();

        const waiter = yield* bureau
          .capture(ID, Effect.succeed(opened), cancel)
          .pipe(Effect.forkChild);

        yield* Deferred.await(committing);
        yield* Deferred.succeed(cancel, true);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(release, true);
        assert.equal(yield* Fiber.join(waiter), opened.out);
        const pair = yield* records.open(ID);
        assert.equal(pair.seal.id, opened.seal.id);
        assert.deepEqual(pair.ledger, opened.ledger);
      }),
    (records) => (id, revision) =>
      Deferred.succeed(committing, true).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(records.commit(id, revision))
      )
  );
});

test("a live capture attempt that interrupts itself replies WriterStopped with its review claim key", () =>
  withCapture((bureau, records) =>
    Effect.gen(function* selfInterrupt() {
      const entered = yield* Deferred.make<true>();
      const cut = yield* Deferred.make<true>();
      const latch = yield* Deferred.make<true>();

      const waiter = yield* bureau
        .capture(
          ID,
          Deferred.succeed(entered, true).pipe(
            Effect.andThen(Deferred.await(cut)),
            Effect.andThen(Effect.interrupt)
          ),
          latch
        )
        .pipe(Effect.forkChild);

      yield* Deferred.await(entered);

      const states = yield* Stream.runHead(bureau.states(ID));

      assert.ok(Option.isSome(states) && states.value.includes("capturing"));
      assert.equal(yield* Deferred.isDone(latch), false);
      yield* Deferred.succeed(cut, true);

      const error = yield* Fiber.join(waiter).pipe(Effect.flip);

      assert.ok(
        error instanceof WriterStopped,
        `expected WriterStopped, got ${error._tag}`
      );
      assert.equal(error.key, reviewClaim(ID));
      assert.equal(yield* Deferred.isDone(latch), false);
      assert.equal(existsSync(path.join(records.root, ID)), false);
    })
  ));

test("interrupting the capture caller interrupts its wait and trips the attempt latch", () =>
  withCapture((bureau) =>
    Effect.gen(function* callerInterrupt() {
      const entered = yield* Deferred.make<true>();
      const latch = yield* Deferred.make<true>();

      const waiter = yield* bureau
        .capture(
          ID,
          Deferred.succeed(entered, true).pipe(Effect.andThen(Effect.never)),
          latch
        )
        .pipe(Effect.forkChild);

      yield* Deferred.await(entered);
      yield* Fiber.interrupt(waiter);

      const exit = yield* Fiber.await(waiter);

      assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      assert.equal(yield* Deferred.isDone(latch), true);
    })
  ));

test("a capture reply retains the typed failure in a mixed failure and interruption cause", () =>
  withCapture((bureau, records) =>
    Effect.gen(function* mixedCause() {
      const failure = "capture preparation failed";
      const cause = Cause.combine(Cause.interrupt(), Cause.fail(failure));

      const exit = yield* Effect.exit(
        bureau.capture(ID, Effect.failCause(cause))
      );

      assert.ok(Exit.isFailure(exit));
      assert.ok(Cause.hasInterrupts(exit.cause));
      assert.deepEqual(Cause.findErrorOption(exit.cause), Option.some(failure));
      assert.equal(existsSync(path.join(records.root, ID)), false);
    })
  ));
