import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, join } from "@xstate/effect";
import { Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import { channelOf } from "../../src/platform/mailroom/reply-channel.ts";
import { RequestIdSchema } from "../../src/platform/platform.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { SealNotFound } from "../../src/records/record-errors.ts";
import { Records, StoreVersion } from "../../src/records/records.ts";
import {
  finished,
  reviewCancellation,
  ReviewJobs,
  reviewJobs,
  submitReviewCommand,
} from "../../src/review/door.ts";
import {
  restoreLogic,
  transactLogic,
} from "../../src/review/effect/invokes.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const at = EpochMillis.make(1_767_225_600_000.25);
const seal = bareSeal({});
const { id } = seal;

for (const taken of [false, true]) {
  test(`interrupting a Review ask ${taken ? "keeps the taken latch until the job settles" : "discards its queued job and latch"}`, async () => {
    await runPromise(
      Effect.gen(function* cancellation() {
        const requestId = RequestIdSchema.make("cancelled-command");
        const submitted = yield* Deferred.make<true>();
        const jobs = reviewJobs();
        const cancels = reviewCancellation();

        const submit = submitReviewCommand(
          {
            ask: (_, _seal, event) =>
              Effect.sync(() => event(requestId)).pipe(
                Effect.andThen(Deferred.succeed(submitted, true)),
                Effect.andThen(Effect.never)
              ),
            post: () =>
              Effect.sync(() => {
                throw new Error("this command is submitted as an ask");
              }),
          },
          channelOf<true, never>("1 minute"),
          jobs,
          cancels
        );

        const caller = yield* submit(id, (guard) =>
          guard(
            Effect.sync(() => {
              throw new Error("cancelled body entered");
            })
          ).pipe(Effect.as(finished(undefined)))
        ).pipe(Effect.forkChild);

        yield* Deferred.await(submitted);
        const latch = Option.getOrThrow(cancels.latchOf(requestId));
        const job = taken ? yield* jobs.take(requestId) : Option.none();
        yield* Fiber.interrupt(caller);

        assert.ok(yield* Deferred.isDone(latch));
        assert.ok(Option.isNone(yield* jobs.take(requestId)));

        if (Option.isSome(job)) {
          assert.equal(
            Option.getOrUndefined(cancels.latchOf(requestId)),
            latch
          );
          yield* job.value;
        }

        assert.ok(Option.isNone(cancels.latchOf(requestId)));
      })
    );
  });
}

test("the transaction invoke consumes the staged job once, and an empty turn leaves the seal alone", async () => {
  await runPromise(
    Effect.gen(function* transact() {
      yield* TestClock.setTime(at);
      const jobs = reviewJobs();
      const requestId = RequestIdSchema.make("queued-command");

      const run = createEffectActor(transactLogic, {
        input: { id, requestId },
      }).pipe(
        Effect.flatMap(join),
        Effect.provideService(ReviewJobs, jobs),
        Effect.scoped
      );

      const version = StoreVersion.make({
        commit: null,
        ledger: null,
        seal: null,
      });

      jobs.queue(requestId, Effect.succeed({ at, seal, version }));

      assert.deepEqual(yield* run, { at, seal, version });
      assert.deepEqual(yield* run, { at, seal: undefined, version: undefined });
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("restore uses the authoritative pair and version returned by a single open, and retains load failures", async () => {
  await runPromise(
    Effect.gen(function* restore() {
      yield* TestClock.setTime(at);

      const version = yield* Schema.decodeEffect(StoreVersion)({
        commit: null,
        ledger: null,
        seal: { ino: "10", mtime: at, size: 34 },
      });

      const opened: string[] = [];
      const missing = new SealNotFound({ id });
      let shouldFail = false;

      const run = createEffectActor(restoreLogic, { input: { id } }).pipe(
        Effect.flatMap(join),
        Effect.scoped,
        Effect.provide(
          Layer.mock(Records, {
            root: "/unused-store",
            open: (key) =>
              Effect.suspend(() => {
                opened.push(key);

                return shouldFail
                  ? Effect.fail(missing)
                  : Effect.succeed({ ledger: emptyLedger, seal, version });
              }),
          })
        )
      );

      assert.deepEqual(yield* run, { at, seal, version });
      shouldFail = true;
      assert.equal(yield* run.pipe(Effect.flip), missing);
      assert.deepEqual(opened, [id, id]);
    }).pipe(Effect.provide(TestClock.layer()))
  );
});
