// A reload with host events still queued in a Ship actor's inbox loses none of them: the stopping ship hands what it
// never took up (and a job it was still reading for) to the ship's next writer in the process, which takes it up first.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  Queue,
  Schema,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";

import { HOOK_DEADLINE } from "../../src/platform/hook-deadline.ts";
import { FLUSH_DEADLINE } from "../../src/platform/mailroom/deadlines.ts";
import { ShipState } from "../../src/workflow/ship/state.ts";
import { nothingLive } from "../globals.ts";
import { harness, present, repo, settled, testWorld } from "../harness.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const shipOf = (sessionID: string) =>
  Schema.decodeUnknownSync(ShipState)(
    present(testWorld().storage.get(`ship:${sessionID}`))
  );

const DEADLINE_MS = 10_000;

test(
  "a reload while a ship's job still reads and another event waits in its inbox hands both to the next activation's ship, which records them",
  { timeout: 30_000 },
  () =>
    runPromise(
      Effect.gen(function* handedOver() {
        assert.equal(Duration.toMillis(HOOK_DEADLINE), DEADLINE_MS);
        assert.equal(Duration.toMillis(FLUSH_DEADLINE), DEADLINE_MS);
        yield* TestClock.setTime(Date.now());
        const context = yield* Effect.context<never>();
        const clock = yield* Clock.Clock;
        const sleeps = yield* Queue.unbounded<true>();

        const recording: Clock.Clock = {
          ...clock,
          sleep: (duration) =>
            Duration.toMillis(duration) === DEADLINE_MS
              ? Effect.forkChild(clock.sleep(duration), {
                  startImmediately: true,
                }).pipe(
                  // A fresh fiber starts the real TestClock sleep before we record it.
                  Effect.tap(() => Queue.offer(sleeps, true)),
                  Effect.flatMap(Fiber.join)
                )
              : clock.sleep(duration),
        };

        const run = <A, E>(effect: Effect.Effect<A, E>) =>
          Effect.runPromiseWith(context)(
            effect.pipe(Effect.provideService(Clock.Clock, recording))
          );

        const adjust = (duration: Duration.Input) =>
          Effect.runPromiseWith(context)(TestClock.adjust(duration));

        const registered = (operation: Promise<unknown>, count: number) =>
          run(
            Effect.raceFirst(
              Queue.takeN(sleeps, count).pipe(Effect.as(true)),
              Effect.promise(() => operation)
            )
          );

        yield* Effect.promise(async () => {
          const dir = repo();
          const ids = "ship-handover";
          const h = await harness(dir, ids, run);
          await settled(adjust);

          const lead = h.S("lead");

          await h.createSession("lead", "build");
          await h.ship("");
          await h.deliver();
          await settled(adjust);
          assert.equal(shipOf(lead).status, "active");

          // The ship's next read of its record is held: the job it starts stays busy reading.
          const held = Promise.withResolvers<null>();
          const reading = Promise.withResolvers<null>();
          const watchdog = new AbortController();

          h.beforeStorageGet(async (key) => {
            if (key === `ship:${lead}`) {
              h.beforeStorageGet();
              reading.resolve(null);
              await held.promise;
            }
          });

          try {
            const readInTime = async () => {
              try {
                assert.equal(
                  await Promise.race([
                    reading.promise.then(() => "reading"),
                    delay(5000, "not reading", { signal: watchdog.signal }),
                  ]),
                  "reading",
                  "the ship is reading for the first notice"
                );
              } finally {
                watchdog.abort();
              }
            };

            const notice = async (
              child: string,
              read?: () => Promise<void>
            ) => {
              await run(Queue.clear(sleeps));

              // The first hook wait is for admission; the second is for the admitted job's reply.
              const emitted = h.notice(child);

              const [armed] = await Promise.all([
                registered(emitted, 2),
                read?.(),
              ]);

              assert.equal(
                armed,
                true,
                "the tap is waiting on the admitted notice"
              );

              await adjust(DEADLINE_MS);

              return emitted;
            };

            const one = await notice("first", readInTime);
            const two = await notice("second");

            await run(Queue.clear(sleeps));
            const closing = run(Scope.close(h.scope, Exit.void));

            assert.equal(
              await registered(closing, 1),
              true,
              "the old activation is waiting for its Ship to yield"
            );
            await adjust(DEADLINE_MS);
            // The Ship's flush expired. Wait for real disposal (including lease I/O) without advancing to the
            // Mailroom's close cap; the replacement must not overlap the retiring activation.
            await closing;
            assert.ok(nothingLive(), "the old activation has fully stopped");
            assert.deepEqual(shipOf(lead).notices ?? {}, {});

            const successor = await harness(dir, ids, run);
            await settled(adjust);

            const notices = shipOf(lead).notices ?? {};

            assert.equal(
              notices[one.id],
              successor.S("first"),
              "the notice its job was reading for is recorded"
            );
            assert.equal(
              notices[two.id],
              successor.S("second"),
              "the notice that waited in its inbox is recorded"
            );
          } finally {
            watchdog.abort();
            held.resolve(null);
            h.beforeStorageGet();
          }
        });
      }).pipe(Effect.provide(TestClock.layer()))
    )
);
