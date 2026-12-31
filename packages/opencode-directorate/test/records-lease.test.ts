import { afterEach, test } from "bun:test";
// The heartbeat lease: activations in one process share it, another server process is refused until the holder
// releases, dies, or stops heartbeating for 90 s, and a holder finds out it lost the lease.
import assert from "node:assert/strict";

import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Clock,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Schedule,
  Schema,
  Scope,
} from "effect";
import { badArgument } from "effect/PlatformError";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";

import { reviewClaim } from "../src/platform/claims.ts";
import { ServerElsewhere } from "../src/platform/platform.ts";
import {
  nodeProcessIdentity,
  ProcessIdentity,
} from "../src/platform/process-identity.ts";
import { ServerLease } from "../src/records/lease.ts";
import { LEASE_FILE } from "../src/records/lease/file.ts";
import {
  HeldElsewhere,
  LeaseGranted,
  LeaseUnplaced,
} from "../src/records/lease/protocol.ts";
import { holdingKey, leaseRegistry } from "../src/records/lease/registry.ts";
import { recordClaims } from "../src/records/lease/resource.ts";
import { StateRoot } from "../src/records/state-root.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { isolatedTestEnv } from "./env.ts";
import { runPromise as runLogged, verifyLogs } from "./logs.ts";
import { spawnOwned } from "./process.ts";
import { makeTestDir } from "./scratch.ts";
import { checkpoints } from "./sync.ts";

afterEach(verifyLogs);

const HEARTBEAT_MS = 15_000;
const STALE_MS = 90_000;

const { join, resolve } = Effect.runSync(
  Path.Path.pipe(Effect.provide(NodePath.layer))
);

const runPromise = async <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem>
) => await runLogged(effect.pipe(Effect.provide(NodeFileSystem.layer)));

const isGranted = Schema.is(LeaseGranted);
const isHeldElsewhere = Schema.is(HeldElsewhere);

const fresh = () => {
  const dir = makeTestDir("directorate-lease-");

  return { dir, state: join(dir, "state") };
};

/** PIDs the fake process table reports alive. */
const alive = new Set<number>();
const TEST_HOST = "lease-test.local";

/** A server process with `pid` on this host, judging liveness by `alive`. */
const fakeProcess = (pid: number, host = TEST_HOST, startedAt = 1) =>
  Layer.succeed(
    ProcessIdentity,
    ProcessIdentity.of({
      host,
      startedAt,
      isAlive: (other) => Effect.sync(() => alive.has(other)),
      pid,
    })
  );

/** A ServerLease as a server process configured by `env` builds it, with `identity` for its process. */
const leaseFor = (
  env: Record<string, string>,
  identity: Layer.Layer<ProcessIdentity>
) =>
  Effect.service(ServerLease).pipe(
    Effect.provide(
      ServerLease.layer.pipe(
        Layer.provide(Layer.merge(StateRoot.layer, identity)),
        Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))
      )
    )
  );

/** A simulated server process `pid` whose state root is `state`. */
const server = (state: string, pid: number) => {
  alive.add(pid);

  return leaseFor({ DIRECTORATE_STATE_DIR: state }, fakeProcess(pid));
};

/** Acquires in a fresh scope; closing the returned scope releases. */
const acquireIn = Effect.fnUntraced(function* acquiring(
  lease: ServerLease["Service"],
  makeScope: Effect.Effect<Scope.Closeable> = Scope.make()
) {
  const scope = yield* makeScope;
  const outcome = yield* lease.acquire.pipe(Scope.provide(scope));

  return { outcome, release: Scope.close(scope, Exit.void) };
});

const acquireScopedIn = (lease: ServerLease["Service"]) =>
  Scope.Scope.pipe(
    Effect.flatMap((parent) => acquireIn(lease, Scope.fork(parent)))
  );

/** Places a lease file in `state` as another process would, its heartbeat (mtime) at `heartbeatAt`. */
const plant = Effect.fnUntraced(function* plant(
  disk: FileSystem.FileSystem,
  state: string,
  holder: { host?: string; pid: number },
  heartbeatAt: number
) {
  const file = join(state, LEASE_FILE);

  yield* disk.makeDirectory(state, { recursive: true });
  yield* disk.writeFileString(
    file,
    JSON.stringify({
      acquiredAt: heartbeatAt,
      host: holder.host ?? TEST_HOST,
      pid: holder.pid,
      token: `planted-${holder.pid}`,
    })
  );
  yield* disk.utimes(file, new Date(heartbeatAt), new Date(heartbeatAt));
});

const decodePid = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Finite }))
);

/** The pid the lease file in `state` names, if there is one. */
const holderPid = Effect.fnUntraced(function* holderPid(
  disk: FileSystem.FileSystem,
  state: string
) {
  const file = join(state, LEASE_FILE);

  return (yield* disk.exists(file))
    ? Option.getOrUndefined(decodePid(yield* disk.readFileString(file)))?.pid
    : null;
});

const mtime = (disk: FileSystem.FileSystem, file: string) =>
  disk
    .stat(file)
    .pipe(Effect.map((info) => Option.getOrThrow(info.mtime).getTime()));

const withTestClock = async <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem>
) =>
  await runPromise(
    Effect.gen(function* testClock() {
      yield* TestClock.setTime(0);

      return yield* effect;
    }).pipe(Effect.provide(TestClock.layer()))
  );

test("boot waits for a live local owner even after 90 seconds, then recovers its claim after process death", async () => {
  const { state } = fresh();
  const pid = 2012;
  const probes: number[] = [];

  await runPromise(
    Effect.gen(function* contestedBoot() {
      const fs = yield* FileSystem.FileSystem;
      const claims = yield* recordClaims;
      const at = join(state, ".claims");
      const peer = join(state, "peer");
      yield* claims.ensure;
      yield* plant(fs, peer, { pid }, 0);
      yield* fs.link(join(peer, LEASE_FILE), join(at, "boot.claim-1-2"));

      const lease = yield* ServerLease;
      assert.ok(isGranted(yield* lease.acquire));
      yield* claims.boot(
        Effect.gen(function* admitted() {
          assert.deepEqual(probes, [pid, pid], "a live holder forces a retry");
          const [marker, ...others] = yield* fs.readDirectory(at);
          assert.ok(marker !== undefined);
          assert.deepEqual(others, []);
          assert.equal(
            yield* fs.readFileString(join(at, marker)),
            yield* fs.readFileString(claims.heartbeat)
          );
        })
      );
      assert.deepEqual(
        yield* fs.readDirectory(at),
        [],
        "boot releases its claim while the server remains live"
      );
      assert.ok(yield* fs.exists(claims.heartbeat));
    }).pipe(
      Effect.provide(ServerLease.station),
      Effect.provideService(StateRoot, state),
      Effect.provideService(ProcessIdentity, {
        host: TEST_HOST,
        pid: 1012,
        startedAt: 1,
        isAlive: (other) => Effect.sync(() => probes.push(other) === 1),
      }),
      Effect.provide(NodePath.layer),
      Effect.scoped
    )
  );
});

const stationFor = (state: string, pid: number, startedAt = 1) =>
  ServerLease.station.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(StateRoot, state),
        fakeProcess(pid, TEST_HOST, startedAt),
        NodePath.layer
      )
    )
  );

test("a restart with the same PID recovers the old boot claim and still respects a current claim", async () => {
  const { state } = fresh();
  const pid = 1013;
  await runPromise(
    Effect.gen(function* restart() {
      const fs = yield* FileSystem.FileSystem;

      const previous = yield* recordClaims.pipe(
        Effect.provide(fakeProcess(pid, TEST_HOST, 1))
      );

      const station = yield* ServerLease;
      const claims = yield* recordClaims;
      yield* claims.ensure;
      const boot = claims.at("boot");
      const directory = join(state, ".claims");
      const peer = join(state, "peer");
      yield* plant(fs, peer, { pid }, 0);

      // Keep the previous holder's link as a crash would.
      const abandoned = yield* Scope.fork(yield* Effect.scope);
      yield* previous.permits
        .hold(boot, join(peer, LEASE_FILE))
        .pipe(Scope.provide(abandoned));
      assert.ok(isGranted(yield* station.acquire));
      yield* claims.boot(
        Effect.gen(function* competing() {
          const collision = yield* claims.permits
            .hold(boot, claims.heartbeat)
            .pipe(Effect.scoped, Effect.flip);

          assert.match(collision.message, /Another Directorate operation/u);
        })
      );
      assert.deepEqual(yield* fs.readDirectory(directory), []);
    }).pipe(Effect.provide(stationFor(state, pid, 2)), Effect.scoped)
  );
});

test("a remote writer keeps its seal when its heartbeat stalls beyond 90 seconds", async () => {
  const { state } = fresh();
  await runPromise(
    Effect.gen(function* pausedWriter() {
      const fs = yield* FileSystem.FileSystem;
      const claims = yield* recordClaims;

      const other = yield* recordClaims.pipe(
        Effect.provide(fakeProcess(2014, "peer.example"))
      );

      const station = yield* ServerLease;
      assert.ok(isGranted(yield* station.acquire));
      yield* claims.ensure;
      const seal = SealIdSchema.make("directorate-20260101000000-abcdef");
      const key = claims.at(reviewClaim(seal));
      yield* Effect.gen(function* paused() {
        yield* claims.permits.hold(key, claims.heartbeat);
        yield* fs.utimes(claims.heartbeat, new Date(0), new Date(0));
        assert.equal(
          yield* other.maintain(seal, Effect.void),
          false,
          "maintenance must skip a paused writer"
        );

        const collision = yield* other.permits
          .temporary(key)
          .pipe(Effect.scoped, Effect.flip);

        assert.match(collision.message, /Another Directorate operation/u);
      }).pipe(Effect.scoped);
      assert.equal(yield* other.maintain(seal, Effect.void), true);
    }).pipe(Effect.provide(stationFor(state, 1014)), Effect.scoped)
  );
});

test("the lease uses the configured root alone, falling back to the default", async () => {
  const { dir } = fresh();
  const home = join(dir, "home");
  const profile = join(dir, "profile");
  const xdg = join(dir, "xdg");
  const identity = fakeProcess(1001);
  const override = join(dir, "override");
  const xdgRoot = join(xdg, "opencode-directorate");

  const local = (root: string) =>
    join(root, ".local", "state", "opencode-directorate");

  const roots = async (env: Record<string, string>) =>
    await runPromise(
      leaseFor(env, identity).pipe(Effect.map((lease) => lease.roots))
    );

  assert.deepEqual(await roots({ HOME: home, USERPROFILE: profile }), [
    local(home),
  ]);
  assert.deepEqual(await roots({ USERPROFILE: profile }), [local(profile)]);
  assert.deepEqual(await roots({ DIRECTORATE_STATE_DIR: "", HOME: home }), [
    local(home),
  ]);
  assert.deepEqual(await roots({ HOME: home, XDG_STATE_HOME: xdg }), [xdgRoot]);
  assert.deepEqual(
    await roots({
      DIRECTORATE_STATE_DIR: override,
      HOME: home,
      XDG_STATE_HOME: xdg,
    }),
    [override]
  );
  assert.deepEqual(
    await roots({ DIRECTORATE_STATE_DIR: xdgRoot, XDG_STATE_HOME: xdg }),
    [xdgRoot]
  );
  assert.deepEqual(await roots({ DIRECTORATE_STATE_DIR: override }), [
    override,
  ]);
  await assert.rejects(roots({}), /Cannot find a state directory/u);
});

test("activations in one process share the lease and release it with the last scope", async () => {
  const { state } = fresh();

  await runPromise(
    Effect.gen(function* shared() {
      const disk = yield* FileSystem.FileSystem;
      const first = yield* server(state, 1001);
      // A second activation, or a reload's copy of the module: same process, its own service.
      const second = yield* server(state, 1001);

      const a = yield* acquireIn(first);
      const b = yield* acquireIn(second);

      assert.ok(isGranted(a.outcome) && isGranted(b.outcome));
      assert.equal(a.outcome.token, b.outcome.token);
      assert.equal(yield* holderPid(disk, state), 1001);

      yield* a.release;
      assert.equal(
        yield* holderPid(disk, state),
        1001,
        "one activation still holds it"
      );

      yield* b.release;
      assert.equal(yield* disk.exists(join(state, LEASE_FILE)), false);
    })
  );
});

test("another server process is refused while the holder lives, and takes over once it releases", async () => {
  const { state } = fresh();

  await runPromise(
    Effect.gen(function* refused() {
      const disk = yield* FileSystem.FileSystem;
      const primary = yield* server(state, 1001);
      const secondary = yield* server(state, 2002);

      const a = yield* acquireIn(primary);
      const b = yield* acquireIn(secondary);

      assert.ok(isGranted(a.outcome));
      assert.ok(isHeldElsewhere(b.outcome));
      assert.equal(b.outcome.pid, 1001);
      assert.equal(b.outcome.host, undefined, "same host");
      assert.match(
        b.outcome.error.message,
        /already running in OpenCode server process 1001;/u
      );
      assert.equal(Option.getOrUndefined(yield* secondary.holder)?.pid, 1001);
      assert.ok(Option.isNone(yield* primary.holder), "its own holding");

      yield* b.release;
      yield* a.release;

      const promoted = yield* acquireIn(secondary);

      assert.ok(isGranted(promoted.outcome));
      assert.equal(yield* holderPid(disk, state), 2002);

      yield* promoted.release;
    })
  );
});

const heartbeatsIn = (state: string, lease: ServerLease["Service"]) =>
  TestClock.testClockWith((clock) =>
    Effect.gen(function* heartbeats() {
      const disk = yield* FileSystem.FileSystem;
      const arms = yield* Queue.unbounded<number>();

      const armed = clock.withLive(
        Queue.take(arms).pipe(Effect.timeoutOption("5 seconds"))
      );

      const firstBeatArmed = Effect.gen(function* first() {
        const now = yield* Clock.currentTimeMillis;

        assert.equal(
          Option.getOrUndefined(yield* armed),
          now + HEARTBEAT_MS,
          "the first heartbeat is armed"
        );
      });

      const beatAt = Effect.fnUntraced(function* beat(expectedMtime?: number) {
        yield* TestClock.adjust(HEARTBEAT_MS);

        const now = yield* Clock.currentTimeMillis;
        const deadline = yield* armed;
        const file = join(state, LEASE_FILE);

        assert.equal(
          (yield* disk.exists(file)) ? yield* mtime(disk, file) : undefined,
          expectedMtime ?? now,
          `the heartbeat at ${now} ms refreshed the lease`
        );
        assert.equal(
          Option.getOrUndefined(deadline),
          now + HEARTBEAT_MS,
          "the next heartbeat is armed before advancing time"
        );
      });

      // The placing holder captures this clock; neither contenders nor test deadlines use it.
      const acquire = acquireScopedIn(lease).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: (duration) =>
            Effect.gen(function* sleep() {
              const due =
                clock.currentTimeMillisUnsafe() + Duration.toMillis(duration);

              // Register the real TestClock sleep before signaling: mtime can change before the actor re-arms.
              const sleeper = yield* Effect.forkChild(clock.sleep(duration), {
                startImmediately: true,
              });

              yield* Queue.offer(arms, due);
              yield* Fiber.join(sleeper);
            }),
        })
      );

      return { acquire, beatAt, firstBeatArmed, nextBeat: beatAt() };
    })
  );

test("a live holder's heartbeat keeps it; 90 s without one is reclaimed", async () => {
  const { state } = fresh();

  await withTestClock(
    Effect.gen(function* stale() {
      const disk = yield* FileSystem.FileSystem;
      const primary = yield* server(state, 1001);
      const secondary = yield* server(state, 2002);
      const beats = yield* heartbeatsIn(state, primary);
      const a = yield* beats.acquire;

      assert.ok(isGranted(a.outcome));
      yield* beats.firstBeatArmed;

      // Three stale periods, a heartbeat at a time: each one lands, so the lease never ages.
      for (let beat = 0; beat < (STALE_MS * 3) / HEARTBEAT_MS; beat += 1) {
        yield* beats.nextBeat;
      }

      const refused = yield* acquireScopedIn(secondary);

      assert.ok(isHeldElsewhere(refused.outcome), "heartbeats kept it");

      yield* refused.release;
      yield* a.release;

      // A holder that stopped heartbeating at t = 0 (its process alive, as when it is stopped).
      alive.add(3003);
      yield* TestClock.setTime(0);
      yield* plant(disk, state, { pid: 3003 }, 0);
      yield* TestClock.adjust(STALE_MS);

      const atLimit = yield* acquireScopedIn(secondary);

      assert.ok(isHeldElsewhere(atLimit.outcome));
      assert.equal(atLimit.outcome.pid, 3003);
      yield* atLimit.release;

      yield* TestClock.adjust(1);

      const reclaimed = yield* acquireScopedIn(secondary);

      assert.ok(isGranted(reclaimed.outcome));
      assert.equal(yield* holderPid(disk, state), 2002);
      yield* reclaimed.release;
    }).pipe(Effect.scoped)
  );
});

test("refused placement preserves the holder and supplies a host-qualified standby error only for a foreign host", async () => {
  const { state } = fresh();
  const file = join(state, LEASE_FILE);

  await withTestClock(
    Effect.gen(function* refusal() {
      const disk = yield* FileSystem.FileSystem;
      const contender = yield* server(state, 2002);
      alive.add(3005);

      for (const host of [undefined, "elsewhere.example"]) {
        yield* plant(
          disk,
          state,
          host === undefined ? { pid: 3005 } : { host, pid: 3005 },
          0
        );
        const before = yield* disk.readFileString(file);
        const result = yield* acquireIn(contender);
        assert.ok(isHeldElsewhere(result.outcome), "placement must be refused");
        assert.equal(result.outcome.pid, 3005);
        assert.equal(Object.hasOwn(result.outcome, "host"), host !== undefined);
        assert.equal(result.outcome.host, host);
        const standby = result.outcome.error;
        assert.ok(Schema.is(ServerElsewhere)(standby));
        assert.equal(standby.pid, 3005);
        assert.equal(Object.hasOwn(standby, "host"), host !== undefined);
        assert.equal(standby.host, host);
        const where = host === undefined ? "" : ` on ${host}`;
        assert.equal(
          standby.message,
          `The Directorate is already running in OpenCode server process 3005${where}; this server stays on standby and takes over once that process exits. Use the Directorate in that server, or stop it.`
        );
        yield* result.release;
        assert.equal(yield* disk.readFileString(file), before);
      }
    })
  );
});

test("a holder whose pid is gone, or this process's own leftover, is reclaimed at once; another host's is not", async () => {
  const { state } = fresh();

  await withTestClock(
    Effect.gen(function* dead() {
      const disk = yield* FileSystem.FileSystem;
      const secondary = yield* server(state, 2002);

      alive.delete(3004);
      yield* plant(disk, state, { pid: 3004 }, 0);

      const fromDead = yield* acquireIn(secondary);

      assert.ok(isGranted(fromDead.outcome));
      yield* fromDead.release;

      yield* plant(disk, state, { pid: 2002 }, 0);

      const fromOwn = yield* acquireIn(secondary);

      assert.ok(isGranted(fromOwn.outcome));
      yield* fromOwn.release;

      yield* plant(disk, state, { host: "elsewhere.example", pid: 3005 }, 0);

      const fromHost = yield* acquireIn(secondary);

      assert.ok(isHeldElsewhere(fromHost.outcome));
      assert.equal(fromHost.outcome.host, "elsewhere.example");
      assert.match(
        fromHost.outcome.error.message,
        /server process 3005 on elsewhere\.example;/u
      );
      yield* fromHost.release;
      assert.equal(
        yield* holderPid(disk, state),
        3005,
        "a refusal leaves it in place"
      );
    })
  );
});

test("lease freshness uses an unchanged holder payload and the exact 90-second mtime window", async () => {
  const { state } = fresh();
  const file = join(state, "server.lease");

  await withTestClock(
    Effect.gen(function* observation() {
      const disk = yield* FileSystem.FileSystem;
      const placing = yield* server(state, 1001);
      const observer = yield* server(state, 2002);
      const beats = yield* heartbeatsIn(state, placing);
      const acquired = yield* beats.acquire;
      const bytes = yield* disk.readFileString(file);

      assert.ok(isGranted(acquired.outcome));
      assert.deepEqual(JSON.parse(bytes), {
        acquiredAt: 0,
        host: TEST_HOST,
        pid: 1001,
        token: acquired.outcome.token,
      });
      yield* beats.firstBeatArmed;
      yield* beats.nextBeat;
      assert.equal(yield* mtime(disk, file), 15_000);
      assert.equal(yield* disk.readFileString(file), bytes);
      yield* acquired.release;

      yield* disk.writeFileString(
        file,
        JSON.stringify({
          acquiredAt: 0,
          host: "outside.example",
          pid: 3001,
          token: "foreign",
        })
      );
      yield* disk.utimes(file, new Date(1000), new Date(1000));
      yield* TestClock.setTime(91_000);
      const boundary = yield* observer.holder;
      assert.ok(Option.isSome(boundary));
      assert.equal(boundary.value.pid, 3001);
      yield* TestClock.setTime(91_001);
      assert.ok(Option.isNone(yield* observer.holder));
    }).pipe(Effect.scoped)
  );
});

test("reclaim restores the lease moved after judgment unless a third owner already won the file", async () => {
  const { dir } = fresh();
  const now = 2 * STALE_MS;

  await withTestClock(
    Effect.gen(function* reclaim() {
      yield* TestClock.setTime(now);
      const real = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;

      for (const winner of ["replacement", "third"] as const) {
        const root = paths.join(dir, winner);
        const file = paths.join(root, "server.lease");
        const pid = winner === "replacement" ? 3002 : 3003;
        let moved = false;

        yield* plant(real, root, { pid: 3001 }, 0);

        const racing = FileSystem.FileSystem.of({
          ...real,
          rename: (from, to) =>
            Effect.gen(function* move() {
              if (from === file && !moved) {
                yield* real.remove(file);
                yield* plant(
                  real,
                  root,
                  { host: "elsewhere.example", pid: 3002 },
                  now
                );
                yield* real.rename(from, to);
                moved = true;

                if (winner === "third") {
                  yield* plant(
                    real,
                    root,
                    { host: "elsewhere.example", pid: 3003 },
                    now
                  );
                }
              } else {
                yield* real.rename(from, to);
              }
            }),
        });

        const lease = yield* ServerLease.pipe(
          Effect.provide(ServerLease.layer),
          Effect.provideService(FileSystem.FileSystem, racing),
          Effect.provideService(StateRoot, root),
          Effect.provide(
            Layer.merge(
              fakeProcess(1001),
              ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))
            )
          )
        );

        const { outcome } = yield* acquireScopedIn(lease);

        assert.ok(moved);
        assert.ok(isHeldElsewhere(outcome), `${winner} must keep the lease`);
        assert.equal(outcome.pid, pid);
        assert.equal(yield* holderPid(real, root), pid);
        assert.deepEqual(yield* real.readDirectory(root), ["server.lease"]);
      }
    }).pipe(
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
      Effect.scoped
    )
  );
});

test("placement removes each raced orphan and reports the third failed link, then cleans its staged file", async () => {
  const { state } = fresh();
  const file = join(state, LEASE_FILE);

  await withTestClock(
    Effect.gen(function* contention() {
      const real = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const links: string[] = [];

      const racing = FileSystem.FileSystem.of({
        ...real,
        link: (from, to) =>
          Effect.gen(function* racedLink() {
            assert.equal(to, file);
            assert.ok(from.startsWith(`${state}${paths.sep}`), from);
            assert.ok(
              (yield* real.readFileString(from)).includes('"pid":2002')
            );
            assert.equal(
              yield* real.exists(file),
              false,
              "previous orphan was removed"
            );
            links.push(from);
            yield* plant(real, state, { pid: 2002 }, 0);

            return yield* badArgument({
              description: `raced link ${links.length}`,
              method: "link",
              module: "FileSystem",
            });
          }),
      });

      const lease = yield* ServerLease.pipe(
        Effect.provide(ServerLease.layer),
        Effect.provideService(FileSystem.FileSystem, racing),
        Effect.provideService(StateRoot, state),
        Effect.provide(
          Layer.merge(
            fakeProcess(2002),
            ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))
          )
        )
      );

      const failure = yield* lease.acquire.pipe(Effect.flip);
      assert.ok(Schema.is(LeaseUnplaced)(failure));
      assert.equal(links.length, 3, failure.message);
      assert.equal(new Set(links).size, 1);
      assert.match(failure.message, /raced link 3/u);
      assert.doesNotMatch(failure.message, /raced link [12]/u);
      assert.deepEqual(yield* real.readDirectory(state), []);
    }).pipe(
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
      Effect.scoped
    )
  );
});

test("the last release removes only its token from the canonical lease file", async () => {
  const { dir } = fresh();

  await withTestClock(
    Effect.gen(function* vacate() {
      const disk = yield* FileSystem.FileSystem;
      const original = join(dir, "original");
      const replaced = join(dir, "replaced");
      const a = yield* acquireIn(yield* server(original, 1001));
      const b = yield* acquireIn(yield* server(replaced, 1001));

      assert.ok(isGranted(a.outcome));
      assert.ok(isGranted(b.outcome));
      assert.deepEqual(yield* disk.readDirectory(original), ["server.lease"]);
      assert.deepEqual(yield* disk.readDirectory(replaced), ["server.lease"]);

      yield* plant(disk, replaced, { pid: 1001 }, 0);
      const other = yield* disk.readFileString(join(replaced, "server.lease"));

      yield* a.release;
      yield* b.release;
      assert.deepEqual(yield* disk.readDirectory(original), []);
      assert.equal(
        yield* disk.readFileString(join(replaced, "server.lease")),
        other
      );
    })
  );
});

test("an existing lease with unreported mtime is fresh, not absent or as old as its payload", async () => {
  const { state } = fresh();
  const file = join(state, LEASE_FILE);

  await withTestClock(
    Effect.gen(function* incumbent() {
      yield* TestClock.setTime(2 * STALE_MS);
      const fs = yield* FileSystem.FileSystem;
      yield* plant(fs, state, { host: "elsewhere.example", pid: 3005 }, 0);

      const unreported = FileSystem.FileSystem.of({
        ...fs,
        stat: (path) =>
          fs
            .stat(path)
            .pipe(Effect.map((info) => ({ ...info, mtime: Option.none() }))),
      });

      const lease = yield* ServerLease.pipe(
        Effect.provide(ServerLease.layer),
        Effect.provideService(FileSystem.FileSystem, unreported),
        Effect.provideService(ProcessIdentity, {
          host: TEST_HOST,
          startedAt: 1,
          isAlive: () =>
            Effect.sync(() => {
              throw new Error("foreign host must not probe local PID");
            }),
          pid: 2002,
        }),
        Effect.provideService(StateRoot, state),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({})))
      );

      assert.ok(Option.exists(yield* lease.holder, isHeldElsewhere));
      const acquired = yield* acquireScopedIn(lease);
      assert.ok(isHeldElsewhere(acquired.outcome));
      assert.equal(yield* holderPid(fs, state), 3005);
      yield* acquired.release;

      yield* fs.remove(file);
      assert.ok(Option.isNone(yield* lease.holder));
    }).pipe(
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
      Effect.scoped
    )
  );
});

test("heartbeat read and write faults keep the owner until a stale takeover is observed", async () => {
  const { state } = fresh();
  const file = join(state, LEASE_FILE);

  await withTestClock(
    Effect.gen(function* interruptedRefresh() {
      alive.add(1001);
      const real = yield* FileSystem.FileSystem;

      const fault = badArgument({
        description: "cannot refresh lease",
        method: "utimes",
        module: "FileSystem",
      });

      let failing: "read" | "write" | undefined;

      const unreliable = FileSystem.FileSystem.of({
        ...real,
        readFileString: (path, encoding) =>
          failing === "read" && path === file
            ? Effect.fail(fault)
            : real.readFileString(path, encoding),
        utimes: (path, atime, modifiedAt) =>
          failing === "write" && path === file
            ? Effect.fail(fault)
            : real.utimes(path, atime, modifiedAt),
      });

      const lease = yield* ServerLease.pipe(
        Effect.provide(ServerLease.layer),
        Effect.provideService(FileSystem.FileSystem, unreliable),
        Effect.provideService(StateRoot, state),
        Effect.provide(
          Layer.merge(
            fakeProcess(1001),
            ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))
          )
        )
      );

      const beats = yield* heartbeatsIn(state, lease);
      const active = yield* beats.acquire;
      assert.ok(isGranted(active.outcome));
      const waiting = yield* Effect.forkChild(lease.lost(active.outcome));
      yield* beats.firstBeatArmed;

      failing = "read";
      yield* beats.beatAt(0);
      failing = "write";

      for (let beat = 1; beat <= 5; beat += 1) {
        yield* beats.beatAt(0);
        assert.equal(
          waiting.pollUnsafe(),
          undefined,
          "a fault did not report loss"
        );
      }

      const contender = yield* server(state, 2002);
      assert.ok(Option.exists(yield* contender.holder, isHeldElsewhere));
      yield* TestClock.adjust(1);
      const replacement = yield* acquireScopedIn(contender);
      assert.ok(isGranted(replacement.outcome));
      assert.equal(yield* holderPid(real, state), 2002);
      assert.equal(waiting.pollUnsafe(), undefined);

      failing = undefined;
      yield* TestClock.adjust(HEARTBEAT_MS - 1);
      yield* Fiber.join(waiting);
      yield* active.release;
      assert.equal(yield* holderPid(real, state), 2002);
      yield* replacement.release;
    }).pipe(
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
      Effect.scoped
    )
  );
});

test("a holder learns at its next heartbeat that its lease was taken or removed", async () => {
  const { state } = fresh();

  await withTestClock(
    Effect.gen(function* lost() {
      const disk = yield* FileSystem.FileSystem;
      const primary = yield* server(state, 1001);
      const beats = yield* heartbeatsIn(state, primary);
      const a = yield* beats.acquire;

      assert.ok(isGranted(a.outcome));

      const grant = a.outcome;
      const waiting = yield* Effect.forkChild(primary.lost(grant));

      yield* beats.firstBeatArmed;
      yield* beats.nextBeat;
      assert.equal(waiting.pollUnsafe(), undefined, "still held");

      alive.add(3006);
      yield* plant(disk, state, { pid: 3006 }, HEARTBEAT_MS);
      yield* TestClock.adjust(HEARTBEAT_MS);
      yield* Fiber.join(waiting);

      // Lost already: a later wait completes at once, and the release leaves the new holder's lease alone.
      yield* primary.lost(grant);
      yield* a.release;
      assert.equal(yield* holderPid(disk, state), 3006);

      yield* disk.remove(join(state, LEASE_FILE));

      const again = yield* beats.acquire;

      assert.ok(isGranted(again.outcome));

      const gone = yield* Effect.forkChild(primary.lost(again.outcome));

      yield* beats.firstBeatArmed;
      yield* disk.remove(join(state, LEASE_FILE));
      yield* TestClock.adjust(HEARTBEAT_MS);
      yield* Fiber.join(gone);
      yield* again.release;
    }).pipe(Effect.scoped)
  );
});

test("holder ignores the default root when overridden and this process’s leftover", async () => {
  const { dir, state } = fresh();
  const xdg = join(dir, "xdg");
  const defaultRoot = join(xdg, "opencode-directorate");

  await withTestClock(
    Effect.gen(function* inspectRoots() {
      const disk = yield* FileSystem.FileSystem;

      const lease = yield* leaseFor(
        { DIRECTORATE_STATE_DIR: state, XDG_STATE_HOME: xdg },
        fakeProcess(1001)
      );

      assert.ok(Option.isNone(yield* lease.holder));
      yield* plant(disk, state, { host: "custom.example", pid: 3002 }, 0);
      assert.equal(Option.getOrUndefined(yield* lease.holder)?.pid, 3002);

      yield* plant(
        disk,
        defaultRoot,
        { host: "default.example", pid: 3001 },
        0
      );
      const first = Option.getOrUndefined(yield* lease.holder);
      assert.equal(first?.pid, 3002);
      assert.equal(first.host, "custom.example");

      yield* plant(disk, defaultRoot, { pid: 1001 }, 0);
      assert.equal(Option.getOrUndefined(yield* lease.holder)?.pid, 3002);
      yield* disk.remove(join(state, LEASE_FILE));
      assert.ok(Option.isNone(yield* lease.holder));
    })
  );
});

test("custom roots are independent even with a common default root", async () => {
  const { dir, state } = fresh();
  const xdg = join(dir, "xdg");
  const defaultRoot = join(xdg, "opencode-directorate");

  await runPromise(
    Effect.gen(function* coverage() {
      const disk = yield* FileSystem.FileSystem;
      alive.add(1001);
      alive.add(2002);

      const custom = yield* leaseFor(
        { DIRECTORATE_STATE_DIR: state, XDG_STATE_HOME: xdg },
        fakeProcess(1001)
      );

      assert.deepEqual(custom.roots, [state]);

      const a = yield* acquireIn(custom);

      assert.ok(isGranted(a.outcome));
      assert.equal(yield* disk.exists(defaultRoot), false);
      assert.equal(yield* holderPid(disk, state), 1001);

      // Another server can acquire its own root immediately.
      const other = yield* leaseFor(
        { DIRECTORATE_STATE_DIR: join(dir, "other"), XDG_STATE_HOME: xdg },
        fakeProcess(2002)
      );

      const b = yield* acquireIn(other);

      assert.ok(isGranted(b.outcome));
      yield* b.release;
      yield* a.release;

      // Holding only the custom root, the first refuses the second, which keeps no default-root lease either.
      const onlyCustom = yield* server(state, 1001);
      const c = yield* acquireIn(onlyCustom);

      assert.deepEqual(onlyCustom.roots, [state]);

      const both = yield* leaseFor(
        { DIRECTORATE_STATE_DIR: state, XDG_STATE_HOME: xdg },
        fakeProcess(2002)
      );

      const d = yield* acquireIn(both);

      assert.ok(isHeldElsewhere(d.outcome));
      assert.equal(yield* disk.exists(join(defaultRoot, LEASE_FILE)), false);
      yield* d.release;
      yield* c.release;
    })
  );
});

test.skipIf(process.platform === "win32")(
  "a real holder process refuses this one while alive or stopped, and its death frees the lease at once",
  async () => {
    const { dir, state } = fresh();

    const env = isolatedTestEnv(dir, {
      overrides: { DIRECTORATE_STATE_DIR: state },
    });

    const ready = await runPromise(Deferred.make<unknown>());

    const child = spawnOwned(
      [process.execPath, join(import.meta.dirname, "records-lease-holder.ts")],
      {
        env,
        ipc: (message) => {
          Deferred.doneUnsafe(ready, Effect.succeed(message));
        },
      }
    );

    try {
      assert.equal(
        await runPromise(
          Effect.raceFirst(
            Deferred.await(ready),
            child.exitedBefore("acquiring the server lease")
          ).pipe(Effect.timeout("10 seconds"))
        ),
        "granted"
      );

      const refuse = async () => {
        await runPromise(
          Effect.gen(function* contender() {
            const lease = yield* leaseFor(env, nodeProcessIdentity);
            const { outcome } = yield* acquireScopedIn(lease);

            assert.ok(isHeldElsewhere(outcome));
            assert.equal(outcome.pid, child.pid);
          }).pipe(Effect.scoped)
        );
      };

      await refuse();
      child.pause();

      // A successful kill(2) sends the signal; ps confirms the process has stopped.
      await runPromise(
        ChildProcessSpawner.use((spawner) =>
          spawner.string(
            ChildProcess.make("/bin/ps", [
              "-o",
              "stat=",
              "-p",
              String(child.pid),
            ])
          )
        ).pipe(
          Effect.timeout("1 second"),
          Effect.map((status) => status.trimStart().startsWith("T")),
          Effect.provide(
            NodeChildProcessSpawner.layer.pipe(
              Layer.provide([NodeFileSystem.layer, NodePath.layer])
            )
          ),
          Effect.repeat({
            schedule: Schedule.spaced("5 millis"),
            until: Boolean,
          }),
          Effect.timeout("5 seconds")
        )
      );

      await refuse();
      const { signalCode, stdout, stderr } = await child.close("SIGKILL");
      assert.equal(signalCode, "SIGKILL");

      await runPromise(
        Effect.gen(function* takeOver() {
          const disk = yield* FileSystem.FileSystem;
          const lease = yield* leaseFor(env, nodeProcessIdentity);
          const { outcome } = yield* acquireScopedIn(lease);

          assert.ok(isGranted(outcome));
          assert.equal(yield* holderPid(disk, state), process.pid);
        }).pipe(Effect.scoped)
      );
      assert.deepEqual([stdout, stderr], ["", ""]);
    } finally {
      await child.close();
    }
  },
  20_000
);

test("a holding placed by one activation outlives that activation while another holds it: the heartbeat goes on, and the lease goes with the last activation's release", async () => {
  const { state } = fresh();
  const file = join(state, LEASE_FILE);

  await withTestClock(
    Effect.gen(function* handOff() {
      alive.add(1001);
      const real = yield* FileSystem.FileSystem;
      let placements = 0;
      let vacates = 0;

      const countedFs = FileSystem.FileSystem.of({
        ...real,
        link: (from, to) =>
          real.link(from, to).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (to === file) {
                  placements += 1;
                }
              })
            )
          ),
        rename: (from, to) =>
          real.rename(from, to).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (from === file) {
                  vacates += 1;
                }
              })
            )
          ),
      });

      const buildLease = Effect.service(ServerLease).pipe(
        Effect.provide(ServerLease.layer),
        Effect.provideService(StateRoot, state),
        Effect.provide(fakeProcess(1001)),
        Effect.provideService(FileSystem.FileSystem, countedFs),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({})))
      );

      const placing = yield* buildLease;
      const joining = yield* buildLease;

      const beats = yield* heartbeatsIn(state, placing);
      const a = yield* beats.acquire;
      const b = yield* acquireScopedIn(joining);

      assert.ok(isGranted(a.outcome));
      assert.ok(isGranted(b.outcome));
      assert.equal(
        b.outcome.token,
        a.outcome.token,
        "the other activation joined the same holding"
      );
      assert.equal(placements, 1, "one placement for both activations");
      assert.equal(vacates, 0, "no vacates while both hold the lease");

      const sharedHolding = holdingAt(state, 1001);
      assert.ok(sharedHolding);

      // The activation that placed it closes: the holding is not its.
      yield* a.release;
      assert.equal(vacates, 0, "never vacated on first release");
      assert.equal(yield* holderPid(real, state), 1001, "never vacated");
      assert.equal(
        holdingAt(state, 1001),
        sharedHolding,
        "the shared holding stays registered for the remaining user"
      );

      yield* beats.firstBeatArmed;
      yield* beats.nextBeat;
      yield* beats.nextBeat;

      assert.equal(
        yield* mtime(real, file),
        2 * HEARTBEAT_MS,
        "the heartbeat goes on"
      );
      assert.equal(vacates, 0, "still zero vacates while heartbeat goes on");
      assert.equal(
        placements,
        1,
        "no fresh placement while the shared holding is live"
      );

      yield* b.release;
      assert.equal(vacates, 1, "exactly one vacate at last release");
      assert.equal(
        yield* real.exists(file),
        false,
        "the last release vacates it"
      );
      assert.equal(
        holdingAt(state, 1001),
        undefined,
        "last release unregisters the holding"
      );

      const freshAfter = yield* acquireScopedIn(joining);
      assert.ok(isGranted(freshAfter.outcome));
      assert.notEqual(
        freshAfter.outcome.token,
        a.outcome.token,
        "fresh placement happens only after last release"
      );
      assert.equal(
        placements,
        2,
        "a second placement occurs only after last release"
      );
      assert.equal(yield* holderPid(real, state), 1001);

      yield* freshAfter.release;
      assert.equal(vacates, 2, "releasing the fresh holding vacates it once");
      assert.equal(yield* real.exists(file), false);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
    )
  );
});

/** The holding this process keeps of `state`'s lease for `pid`, as every activation finds it in the registry. */
const holdingAt = (state: string, pid: number) =>
  leaseRegistry().get(holdingKey(pid, resolve(state)));

const registered = (state: string, pid: number) => {
  const holding = holdingAt(state, pid);

  if (holding === undefined) {
    return Option.none<() => boolean>();
  }

  const { retain } = holding;

  return Option.some(() => retain());
};

test(
  "holding loss latch supports fiber cancellation, opens once on a lost lease, and stays closed on ordinary release",
  { timeout: 10_000 },
  async () => {
    const { state } = fresh();
    const pid = 1001;
    const file = join(state, LEASE_FILE);
    const calls: string[] = [];

    await withTestClock(
      Effect.gen(function* listen() {
        const disk = yield* FileSystem.FileSystem;
        const lease = yield* server(state, pid);
        const beats = yield* heartbeatsIn(state, lease);
        const active = yield* beats.acquire;
        assert.ok(isGranted(active.outcome));
        const holding = holdingAt(state, pid);
        const retain = Option.getOrThrow(registered(state, pid));
        assert.ok(holding);

        const cancelled = yield* Effect.forkChild(
          holding.lost.pipe(
            Effect.andThen(Effect.sync(() => calls.push("removed")))
          ),
          { startImmediately: true }
        );

        yield* Fiber.interrupt(cancelled);

        const observer = yield* Effect.forkChild(
          holding.lost.pipe(
            Effect.andThen(Effect.sync(() => calls.push("lost")))
          ),
          { startImmediately: true }
        );

        const waiting = yield* Effect.forkChild(lease.lost(active.outcome), {
          startImmediately: true,
        });

        yield* beats.firstBeatArmed;
        yield* disk.remove(file);
        yield* TestClock.adjust(HEARTBEAT_MS);
        yield* Fiber.join(waiting);
        yield* Fiber.join(observer);
        assert.equal(retain(), false, "a terminal lost holding refuses retain");
        assert.deepEqual(calls, ["lost"]);
        yield* holding.lost.pipe(
          Effect.andThen(Effect.sync(() => calls.push("late")))
        );
        assert.deepEqual(calls, ["lost", "late"]);
        yield* active.release;
        assert.deepEqual(calls, ["lost", "late"]);

        const ordinary = yield* acquireScopedIn(lease);
        assert.ok(isGranted(ordinary.outcome));
        const current = holdingAt(state, pid);
        assert.ok(current);

        const onOrdinary = yield* Effect.forkChild(
          current.lost.pipe(
            Effect.andThen(Effect.sync(() => calls.push("ordinary release")))
          ),
          { startImmediately: true }
        );

        yield* ordinary.release;
        assert.equal(onOrdinary.pollUnsafe(), undefined);
        yield* Fiber.interrupt(onOrdinary);
        assert.deepEqual(calls, ["lost", "late"]);
        yield* lease.lost(ordinary.outcome);
      }).pipe(Effect.scoped)
    );
  }
);

test("pending placement shares one holding and readiness waits for the actual link", async () => {
  const { state } = fresh();
  const pid = 1001;
  const file = join(state, LEASE_FILE);

  await withTestClock(
    Effect.gen(function* pendingPlacement() {
      const real = yield* FileSystem.FileSystem;
      const entered = yield* Deferred.make<true>();
      const proceed = yield* Deferred.make<true>();
      let links = 0;

      const files = FileSystem.FileSystem.of({
        ...real,
        link: (from, to) =>
          to === file
            ? Effect.sync(() => {
                links += 1;
              }).pipe(
                Effect.andThen(Deferred.succeed(entered, true)),
                Effect.andThen(Deferred.await(proceed)),
                Effect.andThen(real.link(from, to))
              )
            : real.link(from, to),
      });

      const lease = yield* ServerLease.pipe(
        Effect.provide(ServerLease.layer),
        Effect.provideService(FileSystem.FileSystem, files),
        Effect.provideService(StateRoot, state),
        Effect.provide(
          Layer.merge(
            fakeProcess(pid),
            ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))
          )
        )
      );

      const first = yield* acquireScopedIn(lease).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const holding = holdingAt(state, pid);
      assert.ok(
        holding,
        "placement publishes the shared entry while the link is blocked"
      );

      const observed = yield* Effect.forkChild(holding.ready, {
        startImmediately: true,
      });

      const other = yield* acquireScopedIn(lease).pipe(
        Effect.forkChild({ startImmediately: true })
      );

      const before = observed.pollUnsafe();
      const existing = yield* real.exists(file);
      yield* Deferred.succeed(proceed, true);

      assert.equal(before, undefined, "ready does not settle before placement");
      assert.equal(existing, false);
      assert.equal(yield* Fiber.join(observed), true);
      const a = yield* Fiber.join(first);
      const b = yield* Fiber.join(other);
      assert.ok(isGranted(a.outcome) && isGranted(b.outcome));
      assert.equal(a.outcome.token, b.outcome.token);
      assert.equal(holdingAt(state, pid), holding);
      assert.equal(links, 1);
      assert.deepEqual(JSON.parse(yield* real.readFileString(file)), {
        acquiredAt: 0,
        host: TEST_HOST,
        pid,
        token: a.outcome.token,
      });
      yield* a.release;
      assert.equal(yield* holderPid(real, state), pid);
      yield* b.release;
      assert.equal(yield* holding.ready, false);
      assert.equal(yield* real.exists(file), false);
    }).pipe(
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
      Effect.scoped
    )
  );
});

test("last release fences the native holding before vacate and waits for the file to be removed", async () => {
  const { state } = fresh();
  const pid = 1001;
  const file = join(state, LEASE_FILE);

  await runPromise(
    Effect.gen(function* lastRelease() {
      const real = yield* FileSystem.FileSystem;
      const entered = yield* Deferred.make<true>();
      const proceed = yield* Deferred.make<true>();
      let moves = 0;

      const files = FileSystem.FileSystem.of({
        ...real,
        rename: (from, to) =>
          from === file
            ? Effect.sync(() => {
                moves += 1;
              }).pipe(
                Effect.andThen(Deferred.succeed(entered, true)),
                Effect.andThen(Deferred.await(proceed)),
                Effect.andThen(real.rename(from, to))
              )
            : real.rename(from, to),
      });

      const lease = yield* ServerLease.pipe(
        Effect.provide(ServerLease.layer),
        Effect.provideService(FileSystem.FileSystem, files),
        Effect.provideService(StateRoot, state),
        Effect.provide(
          Layer.merge(
            fakeProcess(pid),
            ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))
          )
        )
      );

      const first = yield* acquireScopedIn(lease);
      const last = yield* acquireScopedIn(lease);
      assert.ok(isGranted(first.outcome) && isGranted(last.outcome));
      const holding = holdingAt(state, pid);
      const retain = Option.getOrThrow(registered(state, pid));

      yield* first.release;
      assert.ok(holding);
      assert.equal(holdingAt(state, pid), holding);
      assert.equal(moves, 0);
      assert.ok(yield* real.exists(file));

      const done = yield* last.release.pipe(
        Effect.forkChild({ startImmediately: true })
      );

      const afterFence = holdingAt(state, pid);
      const accepted = retain();

      yield* Deferred.await(entered);
      const pending = done.pollUnsafe();
      const stillThere = yield* real.exists(file);
      yield* Deferred.succeed(proceed, true);
      yield* Fiber.join(done);
      assert.equal(
        afterFence,
        undefined,
        "the last release forgets synchronously"
      );
      assert.equal(accepted, false, "last release fences further retain");
      assert.equal(pending, undefined, "release waits for the blocked vacate");
      assert.equal(stillThere, true);
      assert.equal(moves, 1);
      assert.equal(yield* real.exists(file), false);
    }).pipe(
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
      Effect.scoped
    )
  );
});

test("lease acquisition registers holdings per root and removes them on last release", async () => {
  const { dir, state } = fresh();
  const second = join(dir, "second");
  const pid = 1001;

  await runPromise(
    Effect.gen(function* registrySlot() {
      const first = yield* server(state, pid);
      const other = yield* server(second, pid);
      assert.equal(holdingAt(state, pid), undefined);
      assert.equal(holdingAt(second, pid), undefined);

      const a = yield* acquireScopedIn(first);
      assert.ok(isGranted(a.outcome));
      const current = holdingAt(state, pid);
      assert.ok(current);
      assert.deepEqual(Object.keys(current).toSorted(), [
        "lost",
        "ready",
        "release",
        "released",
        "retain",
        "token",
      ]);

      const b = yield* acquireScopedIn(other);
      assert.ok(isGranted(b.outcome));
      assert.equal(holdingAt(state, pid), current);
      assert.ok(holdingAt(second, pid));
      yield* a.release;
      yield* b.release;
      assert.equal(holdingAt(state, pid), undefined);
      assert.equal(holdingAt(second, pid), undefined);
    }).pipe(Effect.scoped)
  );
});

test("releasing a lost holding cannot forget the fresh holding at the same registry key", async () => {
  const { state } = fresh();
  const pid = 1001;
  const file = join(state, LEASE_FILE);

  await withTestClock(
    Effect.gen(function* replaceLost() {
      const disk = yield* FileSystem.FileSystem;
      const service = yield* server(state, pid);
      const beats = yield* heartbeatsIn(state, service);
      const old = yield* beats.acquire;
      assert.ok(isGranted(old.outcome));
      const before = holdingAt(state, pid);
      assert.ok(before);
      const lost = yield* Effect.forkChild(service.lost(old.outcome));
      yield* beats.firstBeatArmed;
      yield* disk.remove(file);
      yield* TestClock.adjust(HEARTBEAT_MS);
      yield* Fiber.join(lost);
      assert.equal(holdingAt(state, pid), undefined);

      const renewed = yield* acquireScopedIn(service);
      assert.ok(isGranted(renewed.outcome));
      assert.notEqual(renewed.outcome.token, old.outcome.token);
      const replacement = holdingAt(state, pid);
      assert.ok(replacement);
      assert.notEqual(replacement, before);

      yield* old.release;
      assert.equal(holdingAt(state, pid), replacement);
      assert.equal(yield* holderPid(disk, state), pid);
      yield* renewed.release;
      assert.equal(holdingAt(state, pid), undefined);
      assert.equal(yield* disk.exists(file), false);
    }).pipe(Effect.scoped)
  );
});

test("an activation that found the shared holding just before its last user let it go cannot retain it: the lease is vacated only on the last release, and that activation places a fresh one", async () => {
  const { state } = fresh();

  await runPromise(
    Effect.gen(function* letGo() {
      alive.add(1001);
      const sync = yield* checkpoints;
      const paths = yield* Path.Path;
      const file = paths.join(state, LEASE_FILE);
      const real = yield* FileSystem.FileSystem;

      const oldHoldingCaptured = yield* sync.checkpoint<boolean>(
        "old-holding-captured"
      );

      const lastReleaseFenced = yield* sync.checkpoint<boolean>(
        "last-release-fenced"
      );

      const firstDecision = yield* sync.checkpoint<
        "retained" | "waiting" | "placing"
      >("first-decision");

      const vacateGate = yield* sync.gate("vacate", { onClose: "release" });
      const events: string[] = [];
      let leaseAtFreshPlacement: boolean | undefined;

      const placing = yield* Effect.service(ServerLease).pipe(
        Effect.provide(ServerLease.layer),
        Effect.provideService(StateRoot, state),
        Effect.provide(fakeProcess(1001)),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...real,
            rename: (from, to) =>
              from === file
                ? vacateGate.enter.pipe(
                    Effect.andThen(real.rename(from, to)),
                    Effect.tap(() => Effect.sync(() => events.push("vacated")))
                  )
                : real.rename(from, to),
          })
        )
      );

      const joining = yield* Effect.service(ServerLease).pipe(
        Effect.provide(ServerLease.layer),
        Effect.provideService(StateRoot, state),
        Effect.provide(fakeProcess(1001)),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...real,
            makeDirectory: (path, options) =>
              real.exists(file).pipe(
                Effect.tap((exists) =>
                  Effect.sync(() => {
                    leaseAtFreshPlacement = exists;
                    events.push("placing");
                  })
                ),
                Effect.andThen(firstDecision.reach("placing")),
                Effect.andThen(real.makeDirectory(path, options))
              ),
          })
        )
      );

      const a = yield* acquireIn(placing);
      assert.ok(isGranted(a.outcome));
      const initialToken = a.outcome.token;
      const holding = holdingAt(state, 1001);
      const retain = Option.getOrThrow(registered(state, 1001));
      assert.ok(holding);
      const { released } = holding;
      const runRelease = Effect.runForkWith(yield* Effect.context());
      let releaseFiber: Fiber.Fiber<void> | undefined;

      Object.defineProperties(holding, {
        released: {
          value: firstDecision.reach("waiting").pipe(Effect.andThen(released)),
        },
        retain: {
          value: () => {
            oldHoldingCaptured.reachUnsafe(true);
            releaseFiber = runRelease(a.release);
            lastReleaseFenced.reachUnsafe(holdingAt(state, 1001) === undefined);
            const accepted = retain();

            if (accepted) {
              firstDecision.reachUnsafe("retained");
            }

            return accepted;
          },
        },
      });

      const acquiring = yield* acquireIn(joining).pipe(Effect.forkChild);

      yield* Effect.gen(function* verifyFenceBeforeJoin() {
        assert.equal(
          yield* sync.watchdog(
            "old-holding-captured",
            oldHoldingCaptured.await
          ),
          true,
          "the joining activation captured the old holding"
        );
        assert.equal(
          yield* sync.watchdog("last-release-fenced", lastReleaseFenced.await),
          true,
          "last release synchronously fenced and unregistered the old holding"
        );

        const decision = yield* sync.watchdog(
          "first-decision",
          firstDecision.await
        );

        assert.notEqual(
          decision,
          "retained",
          "a holding its last user let go is not retained: its lease is being vacated"
        );
        assert.equal(
          decision,
          "waiting",
          "the joining activation waits before fresh placement"
        );

        yield* sync.watchdog("vacate-entered", vacateGate.entered);
        assert.deepEqual(
          events,
          [],
          "neither vacate nor fresh placement ran while the vacate gate was held"
        );

        yield* vacateGate.release;

        const b = yield* sync.watchdog("join-acquiring", Fiber.join(acquiring));

        assert.deepEqual(events, ["vacated", "placing"]);
        assert.equal(
          leaseAtFreshPlacement,
          false,
          "the last release vacated it"
        );

        assert.ok(isGranted(b.outcome));
        assert.notEqual(
          b.outcome.token,
          initialToken,
          "a fresh holding, not the one let go"
        );
        assert.equal(yield* holderPid(real, state), 1001);

        yield* b.release;
        assert.equal(yield* real.exists(file), false);
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* cleanupQ5() {
            yield* vacateGate.release;

            const acquired = yield* Fiber.await(acquiring);

            if (Exit.isSuccess(acquired)) {
              yield* acquired.value.release;
            }

            if (releaseFiber !== undefined) {
              yield* Fiber.await(releaseFiber);
            }
          })
        )
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeFileSystem.layer,
          NodePath.layer,
          ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))
        )
      )
    )
  );
});
