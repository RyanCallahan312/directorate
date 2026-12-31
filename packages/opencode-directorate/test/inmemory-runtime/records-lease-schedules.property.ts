import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Arbitrary,
  Clock,
  ConfigProvider,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Latch,
  Layer,
  Option,
  Queue,
  Schema,
  Scope,
} from "effect";
import { Path } from "effect/Path";
import { TestClock } from "effect/testing";

import { ProcessIdentity } from "../../src/platform/process-identity.ts";
import { ServerLease } from "../../src/records/lease.ts";
import { LEASE_FILE } from "../../src/records/lease/file.ts";
import {
  LeaseGranted,
  HeldElsewhere,
} from "../../src/records/lease/protocol.ts";
import { StateRoot } from "../../src/records/state-root.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { check } from "../property.ts";

afterEach(verifyLogs);

const TEST_HOST = "lease-schedule.test";

const Schedule = Schema.Struct({
  beats: Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 1 })),
  crashDelay: Schema.Int.check(
    Schema.isBetween({ maximum: 14_999, minimum: 0 })
  ),
  reverse: Schema.Boolean,
});

const isGranted = Schema.is(LeaseGranted);
const isHeldElsewhere = Schema.is(HeldElsewhere);

const leasePid = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Finite }))
);

const acquire = Effect.fnUntraced(function* acquireInScope(
  server: ServerLease["Service"]
) {
  const scope = yield* Scope.fork(yield* Scope.Scope);

  return {
    outcome: yield* server.acquire.pipe(Scope.provide(scope)),
    release: Scope.close(scope, Exit.void),
  };
});

const run = (schedule: typeof Schedule.Type) =>
  TestClock.testClockWith((clock) =>
    Effect.gen(function* runSchedule() {
      const fs = yield* FileSystem.FileSystem;

      const xdg = yield* fs.makeTempDirectoryScoped({
        prefix: "directorate-lease-schedule-",
      });

      const paths = yield* Path;
      const root = paths.join(xdg, "opencode-directorate");
      const file = paths.join(root, LEASE_FILE);

      const [holder, contender] = schedule.reverse
        ? [52_002, 51_001]
        : [51_001, 52_002];

      const crashed = 53_003;
      const alive = new Set([holder, contender, crashed]);
      const frozen = yield* Latch.make();
      const armed = yield* Queue.unbounded<number>();
      const current = fs.readFileString(file).pipe(Effect.flatMap(leasePid));
      let wakes = 0;

      const makeServer = (pid: number) =>
        Effect.service(ServerLease).pipe(
          Effect.provide(
            ServerLease.layer.pipe(
              Layer.provide(StateRoot.layer),
              Layer.provide(
                Layer.succeed(ProcessIdentity, {
                  host: TEST_HOST,
                  startedAt: 1,
                  isAlive: (other) => Effect.sync(() => alive.has(other)),
                  pid,
                })
              ),
              Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromEnvRecord({
                    DIRECTORATE_STATE_DIR: root,
                    XDG_STATE_HOME: xdg,
                  })
                )
              )
            )
          )
        );

      const primary = yield* makeServer(holder);
      const secondary = yield* makeServer(contender);

      const awaitArm = clock.withLive(
        Queue.take(armed).pipe(Effect.timeout("2 seconds"))
      );

      const held = yield* acquire(primary).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: (duration) =>
            Effect.gen(function* sleep() {
              wakes += 1;
              const pause = wakes > schedule.beats;

              const sleeper = yield* Effect.forkChild(clock.sleep(duration), {
                startImmediately: true,
              });

              yield* Queue.offer(armed, wakes);
              yield* Fiber.join(sleeper);

              if (pause) {
                yield* frozen.await;
              }
            }),
        })
      );

      assert.ok(isGranted(held.outcome));

      const lost = yield* Effect.forkChild(primary.lost(held.outcome), {
        startImmediately: true,
      });

      try {
        assert.equal(yield* awaitArm, 1);

        for (let beat = 1; beat <= schedule.beats; beat += 1) {
          yield* TestClock.adjust(15_000);
          assert.equal(yield* awaitArm, beat + 1);
          const mtime = Option.getOrThrow((yield* fs.stat(file)).mtime);
          assert.equal(mtime.getTime(), beat * 15_000);
        }

        yield* TestClock.adjust(90_000);
        const exact = yield* acquire(secondary);
        assert.ok(
          isHeldElsewhere(exact.outcome),
          "exactly 90 seconds old is still held"
        );
        assert.equal(exact.outcome.pid, holder);
        yield* exact.release;
        yield* TestClock.adjust(1);
        const stale = yield* acquire(secondary);
        assert.ok(isGranted(stale.outcome), "90 seconds plus 1 ms is stale");
        assert.equal((yield* current).pid, contender);

        yield* frozen.open;
        yield* clock.withLive(
          Fiber.join(lost).pipe(Effect.timeout("2 seconds"))
        );
        yield* held.release;
        assert.equal(
          (yield* current).pid,
          contender,
          "old release cannot remove the replacement"
        );
        yield* stale.release;

        const now = yield* Clock.currentTimeMillis;
        yield* fs.writeFileString(
          file,
          JSON.stringify({
            acquiredAt: now,
            host: TEST_HOST,
            pid: crashed,
            token: "crash-fixture",
          })
        );
        const initial = new Date(now);
        yield* fs.utimes(file, initial, initial);
        yield* TestClock.adjust(schedule.crashDelay);
        const running = yield* acquire(secondary);
        assert.ok(
          isHeldElsewhere(running.outcome),
          "fresh same-host PID is still alive"
        );
        yield* running.release;
        alive.delete(crashed);
        const dead = yield* acquire(secondary);
        assert.ok(
          isGranted(dead.outcome),
          "fresh same-host leftover is reclaimable once PID is gone"
        );
        assert.equal((yield* current).pid, contender);
        yield* dead.release;
        assert.equal(yield* fs.exists(file), false);
      } finally {
        yield* frozen.open;
      }

      return true;
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
    )
  ).pipe(Effect.provide(TestClock.layer()));

test("lease schedules distinguish heartbeat, stall, reclaim and PID death", async () => {
  await runPromise(
    Effect.gen(function* cases() {
      yield* run({ beats: 1, crashDelay: 0, reverse: false });
      yield* check(Arbitrary.schema(Schedule), run, {
        runs: 12,
        seed: process.env["DIRECTORATE_SCHEDULE_SEED"] ?? 0x6c_07,
      });
    })
  );
});
