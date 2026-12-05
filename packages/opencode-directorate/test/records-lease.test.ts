import { afterEach, onTestFinished, test } from "bun:test";
// The single-server lease: activations in one process share it, another server process is refused until the holder
// releases, dies, or stops heartbeating for 90 s, and a holder finds out it lost the lease.
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
  Predicate,
  Queue,
  Schedule,
  Schema,
  Scope,
} from "effect";
import { badArgument } from "effect/PlatformError";
import { TestClock } from "effect/testing";

import { ServerElsewhere } from "../src/platform/platform.ts";
import {
  nodeProcessIdentity,
  ProcessIdentity,
} from "../src/platform/process-identity.ts";
import { ServerLease } from "../src/records/lease.ts";
import type * as LeaseCopy from "../src/records/lease.ts";
import { LEASE_FILE } from "../src/records/lease/file.ts";
import {
  HeldElsewhere,
  LeaseGranted,
  LeaseUnplaced,
} from "../src/records/lease/protocol.ts";
import type * as ProtocolCopy from "../src/records/lease/protocol.ts";
import { StateRoot } from "../src/records/state-root.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const HEARTBEAT_MS = 15_000;
const STALE_MS = 90_000;

/** The copy's lease service, and the grant class its outcomes are instances of. */
type LeaseModule = Pick<typeof LeaseCopy, "ServerLease"> &
  Pick<typeof ProtocolCopy, "LeaseGranted">;

const { join } = nodePath;

const loadCopy = async (): Promise<LeaseModule> => {
  const copy = mkdtempSync(join(tmpdir(), "directorate-lease-copy-"));

  onTestFinished(() => rmSync(copy, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(copy, "node_modules"),
    "junction"
  );
  cpSync(
    new URL("../package.json", import.meta.url),
    join(copy, "package.json")
  );
  cpSync(new URL("../src", import.meta.url), join(copy, "src"), {
    recursive: true,
  });

  const replica: typeof LeaseCopy = await import(
    pathToFileURL(join(copy, "src/records/lease.ts")).href
  );

  const protocol: typeof ProtocolCopy = await import(
    pathToFileURL(join(copy, "src/records/lease/protocol.ts")).href
  );

  assert.notEqual(replica.ServerLease, ServerLease);

  return {
    LeaseGranted: protocol.LeaseGranted,
    ServerLease: replica.ServerLease,
  };
};

const isGranted = Schema.is(LeaseGranted);
const isHeldElsewhere = Schema.is(HeldElsewhere);

/** A fresh temporary directory, removed with `cleanup`. */
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "directorate-lease-"));

  return {
    cleanup: () => rmSync(dir, { force: true, recursive: true }),
    dir,
    state: join(dir, "state"),
  };
};

/** PIDs the fake process table reports alive. */
const alive = new Set<number>();

/** A server process with `pid` on this host, judging liveness by `alive`. */
const fakeProcess = (pid: number) =>
  Layer.succeed(
    ProcessIdentity,
    ProcessIdentity.of({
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
const acquireIn = (lease: ServerLease["Service"], makeScope = Scope.make()) =>
  Effect.gen(function* acquiring() {
    const scope = yield* makeScope;
    const outcome = yield* lease.acquire.pipe(Scope.provide(scope));

    return { outcome, release: Scope.close(scope, Exit.void) };
  });

const acquireScopedIn = (lease: ServerLease["Service"]) =>
  Scope.Scope.pipe(
    Effect.flatMap((parent) => acquireIn(lease, Scope.fork(parent)))
  );

/** Places a lease file in `state` as another process would, its heartbeat (mtime) at `heartbeatAt`. */
const plant = (
  state: string,
  holder: { host?: string; pid: number },
  heartbeatAt: number
) => {
  const file = join(state, LEASE_FILE);

  mkdirSync(state, { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      acquiredAt: heartbeatAt,
      host: holder.host ?? hostname(),
      pid: holder.pid,
      token: `planted-${holder.pid}`,
    })
  );
  utimesSync(file, new Date(heartbeatAt), new Date(heartbeatAt));
};

const decodePid = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Finite }))
);

/** The pid the lease file in `state` names, if there is one. */
const holderPid = (state: string) => {
  const file = join(state, LEASE_FILE);

  return existsSync(file)
    ? Option.getOrUndefined(decodePid(readFileSync(file, "utf-8")))?.pid
    : null;
};

const withTestClock = <A, E>(effect: Effect.Effect<A, E>) =>
  runPromise(
    Effect.gen(function* testClock() {
      yield* TestClock.setTime(0);

      return yield* effect;
    }).pipe(Effect.provide(TestClock.layer()))
  );

test("the lease covers the default state root before the selected override without duplicate roots", async () => {
  const { cleanup, dir } = fresh();
  const home = join(dir, "home");
  const profile = join(dir, "profile");
  const xdg = join(dir, "xdg");
  const identity = fakeProcess(1001);
  const override = join(dir, "override");
  const xdgRoot = join(xdg, "opencode-directorate");

  const local = (root: string) =>
    join(root, ".local", "state", "opencode-directorate");

  const roots = (env: Record<string, string>) =>
    runPromise(
      leaseFor(env, identity).pipe(Effect.map((lease) => lease.roots))
    );

  try {
    assert.deepEqual(await roots({ HOME: home, USERPROFILE: profile }), [
      local(home),
    ]);
    assert.deepEqual(await roots({ USERPROFILE: profile }), [local(profile)]);
    assert.deepEqual(await roots({ DIRECTORATE_STATE_DIR: "", HOME: home }), [
      local(home),
    ]);
    assert.deepEqual(await roots({ HOME: home, XDG_STATE_HOME: xdg }), [
      xdgRoot,
    ]);
    assert.deepEqual(
      await roots({
        DIRECTORATE_STATE_DIR: override,
        HOME: home,
        XDG_STATE_HOME: xdg,
      }),
      [xdgRoot, override]
    );
    assert.deepEqual(
      await roots({ DIRECTORATE_STATE_DIR: xdgRoot, XDG_STATE_HOME: xdg }),
      [xdgRoot]
    );
    assert.deepEqual(await roots({ DIRECTORATE_STATE_DIR: override }), [
      override,
    ]);
    await assert.rejects(roots({}), /Cannot find a state directory/u);
  } finally {
    cleanup();
  }
});

test("activations in one process share the lease and release it with the last scope", async () => {
  const { cleanup, state } = fresh();

  try {
    await runPromise(
      Effect.gen(function* shared() {
        const first = yield* server(state, 1001);
        // A second activation, or a reload's copy of the module: same process, its own service.
        const second = yield* server(state, 1001);

        const a = yield* acquireIn(first);
        const b = yield* acquireIn(second);

        assert.ok(isGranted(a.outcome) && isGranted(b.outcome));
        assert.equal(a.outcome.token, b.outcome.token);
        assert.equal(holderPid(state), 1001);

        yield* a.release;
        assert.equal(holderPid(state), 1001, "one activation still holds it");

        yield* b.release;
        assert.equal(existsSync(join(state, LEASE_FILE)), false);
      })
    );
  } finally {
    cleanup();
  }
});

test("another server process is refused while the holder lives, and takes over once it releases", async () => {
  const { cleanup, state } = fresh();

  try {
    await runPromise(
      Effect.gen(function* refused() {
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
        assert.equal(holderPid(state), 2002);

        yield* promoted.release;
      })
    );
  } finally {
    cleanup();
  }
});

const heartbeatsIn = (state: string, lease: ServerLease["Service"]) =>
  TestClock.testClockWith((clock) =>
    Effect.gen(function* heartbeats() {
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

      const beatAt = (expectedMtime?: number) =>
        Effect.gen(function* beat() {
          yield* TestClock.adjust(HEARTBEAT_MS);

          const now = yield* Clock.currentTimeMillis;
          const deadline = yield* armed;
          const file = join(state, LEASE_FILE);

          assert.equal(
            existsSync(file) ? statSync(file).mtimeMs : undefined,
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
  const { cleanup, state } = fresh();

  try {
    await withTestClock(
      Effect.gen(function* stale() {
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
        plant(state, { pid: 3003 }, 0);
        yield* TestClock.adjust(STALE_MS);

        const atLimit = yield* acquireScopedIn(secondary);

        assert.ok(isHeldElsewhere(atLimit.outcome));
        assert.equal(atLimit.outcome.pid, 3003);
        yield* atLimit.release;

        yield* TestClock.adjust(1);

        const reclaimed = yield* acquireScopedIn(secondary);

        assert.ok(isGranted(reclaimed.outcome));
        assert.equal(holderPid(state), 2002);
        yield* reclaimed.release;
      }).pipe(Effect.scoped)
    );
  } finally {
    cleanup();
  }
});

test("refused placement preserves the holder and supplies a host-qualified standby error only for a foreign host", async () => {
  const { cleanup, state } = fresh();
  const file = join(state, LEASE_FILE);

  try {
    await withTestClock(
      Effect.gen(function* refusal() {
        const contender = yield* server(state, 2002);
        alive.add(3005);

        for (const host of [undefined, "elsewhere.example"]) {
          plant(
            state,
            host === undefined ? { pid: 3005 } : { host, pid: 3005 },
            0
          );
          const before = readFileSync(file, "utf-8");
          const result = yield* acquireIn(contender);
          assert.ok(
            isHeldElsewhere(result.outcome),
            "placement must be refused"
          );
          assert.equal(result.outcome.pid, 3005);
          assert.equal(
            Object.hasOwn(result.outcome, "host"),
            host !== undefined
          );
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
          assert.equal(readFileSync(file, "utf-8"), before);
        }
      })
    );
  } finally {
    cleanup();
  }
});

test("a holder whose pid is gone, or this process's own leftover, is reclaimed at once; another host's is not", async () => {
  const { cleanup, state } = fresh();

  try {
    await withTestClock(
      Effect.gen(function* dead() {
        const secondary = yield* server(state, 2002);

        alive.delete(3004);
        plant(state, { pid: 3004 }, 0);

        const fromDead = yield* acquireIn(secondary);

        assert.ok(isGranted(fromDead.outcome));
        yield* fromDead.release;

        plant(state, { pid: 2002 }, 0);

        const fromOwn = yield* acquireIn(secondary);

        assert.ok(isGranted(fromOwn.outcome));
        yield* fromOwn.release;

        plant(state, { host: "elsewhere.example", pid: 3005 }, 0);

        const fromHost = yield* acquireIn(secondary);

        assert.ok(isHeldElsewhere(fromHost.outcome));
        assert.equal(fromHost.outcome.host, "elsewhere.example");
        assert.match(
          fromHost.outcome.error.message,
          /server process 3005 on elsewhere\.example;/u
        );
        yield* fromHost.release;
        assert.equal(holderPid(state), 3005, "a refusal leaves it in place");
      })
    );
  } finally {
    cleanup();
  }
});

test("lease freshness uses an unchanged holder payload and the exact 90-second mtime window", async () => {
  const { cleanup, state } = fresh();
  const file = join(state, "server.lease");

  try {
    await withTestClock(
      Effect.gen(function* observation() {
        const placing = yield* server(state, 1001);
        const observer = yield* server(state, 2002);
        const beats = yield* heartbeatsIn(state, placing);
        const acquired = yield* beats.acquire;
        const bytes = readFileSync(file, "utf-8");

        assert.ok(isGranted(acquired.outcome));
        assert.deepEqual(JSON.parse(bytes), {
          acquiredAt: 0,
          host: hostname(),
          pid: 1001,
          token: acquired.outcome.token,
        });
        yield* beats.firstBeatArmed;
        yield* beats.nextBeat;
        assert.equal(statSync(file).mtimeMs, 15_000);
        assert.equal(readFileSync(file, "utf-8"), bytes);
        yield* acquired.release;

        writeFileSync(
          file,
          JSON.stringify({
            acquiredAt: 0,
            host: "outside.example",
            pid: 3001,
            token: "foreign",
          })
        );
        utimesSync(file, new Date(1000), new Date(1000));
        yield* TestClock.setTime(91_000);
        const boundary = yield* observer.holder;
        assert.ok(Option.isSome(boundary));
        assert.equal(boundary.value.pid, 3001);
        yield* TestClock.setTime(91_001);
        assert.ok(Option.isNone(yield* observer.holder));
      }).pipe(Effect.scoped)
    );
  } finally {
    cleanup();
  }
});

test("reclaim restores the lease moved after judgment unless a third owner already won the file", async () => {
  const { cleanup, dir } = fresh();
  const now = 2 * STALE_MS;

  try {
    await withTestClock(
      Effect.gen(function* reclaim() {
        yield* TestClock.setTime(now);
        const real = yield* FileSystem.FileSystem;

        for (const winner of ["replacement", "third"] as const) {
          const root = join(dir, winner);
          const file = join(root, "server.lease");
          const pid = winner === "replacement" ? 3002 : 3003;
          let moved = false;

          plant(root, { pid: 3001 }, 0);

          const racing = FileSystem.FileSystem.of({
            ...real,
            rename: (from, to) =>
              Effect.gen(function* move() {
                if (from === file && !moved) {
                  rmSync(file);
                  plant(root, { host: "elsewhere.example", pid: 3002 }, now);
                  yield* real.rename(from, to);
                  moved = true;

                  if (winner === "third") {
                    plant(root, { host: "elsewhere.example", pid: 3003 }, now);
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
          assert.equal(holderPid(root), pid);
          assert.deepEqual(readdirSync(root), ["server.lease"]);
        }
      }).pipe(
        Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
        Effect.scoped
      )
    );
  } finally {
    cleanup();
  }
});

test("placement removes each raced orphan and reports the third failed link, then cleans its staged file", async () => {
  const { cleanup, state } = fresh();
  const file = join(state, LEASE_FILE);

  try {
    await withTestClock(
      Effect.gen(function* contention() {
        const real = yield* FileSystem.FileSystem;
        const links: string[] = [];

        const racing = FileSystem.FileSystem.of({
          ...real,
          link: (from, to) =>
            Effect.suspend(() => {
              assert.equal(to, file);
              assert.ok(from.startsWith(`${state}${nodePath.sep}`), from);
              assert.ok(readFileSync(from, "utf-8").includes('"pid":2002'));
              assert.equal(
                existsSync(file),
                false,
                "previous orphan was removed"
              );
              links.push(from);
              plant(state, { pid: 2002 }, 0);

              return Effect.fail(
                badArgument({
                  description: `raced link ${links.length}`,
                  method: "link",
                  module: "FileSystem",
                })
              );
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
        assert.deepEqual(readdirSync(state), []);
      }).pipe(
        Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
        Effect.scoped
      )
    );
  } finally {
    cleanup();
  }
});

test("the last release removes only its token from the canonical lease file", async () => {
  const { cleanup, dir } = fresh();

  try {
    await withTestClock(
      Effect.gen(function* vacate() {
        const original = join(dir, "original");
        const replaced = join(dir, "replaced");
        const a = yield* acquireIn(yield* server(original, 1001));
        const b = yield* acquireIn(yield* server(replaced, 1001));

        assert.ok(isGranted(a.outcome));
        assert.ok(isGranted(b.outcome));
        assert.deepEqual(readdirSync(original), ["server.lease"]);
        assert.deepEqual(readdirSync(replaced), ["server.lease"]);

        plant(replaced, { pid: 1001 }, 0);
        const other = readFileSync(join(replaced, "server.lease"), "utf-8");

        yield* a.release;
        yield* b.release;
        assert.deepEqual(readdirSync(original), []);
        assert.equal(
          readFileSync(join(replaced, "server.lease"), "utf-8"),
          other
        );
      })
    );
  } finally {
    cleanup();
  }
});

test("an existing lease with unreported mtime is fresh, not absent or as old as its payload", async () => {
  const { cleanup, state } = fresh();
  const file = join(state, LEASE_FILE);
  plant(state, { host: "elsewhere.example", pid: 3005 }, 0);

  try {
    await withTestClock(
      Effect.gen(function* incumbent() {
        yield* TestClock.setTime(2 * STALE_MS);
        const fs = yield* FileSystem.FileSystem;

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
            isAlive: () => Effect.die("foreign host must not probe local PID"),
            pid: 2002,
          }),
          Effect.provideService(StateRoot, state),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({})))
        );

        assert.ok(Option.exists(yield* lease.holder, isHeldElsewhere));
        const acquired = yield* acquireScopedIn(lease);
        assert.ok(isHeldElsewhere(acquired.outcome));
        assert.equal(holderPid(state), 3005);
        yield* acquired.release;

        yield* fs.remove(file);
        assert.ok(Option.isNone(yield* lease.holder));
      }).pipe(
        Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
        Effect.scoped
      )
    );
  } finally {
    cleanup();
  }
});

test("heartbeat read and write faults keep the owner until a stale takeover is observed", async () => {
  const { cleanup, state } = fresh();
  const file = join(state, LEASE_FILE);

  try {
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
          utimes: (path, atime, mtime) =>
            failing === "write" && path === file
              ? Effect.fail(fault)
              : real.utimes(path, atime, mtime),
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
        assert.equal(holderPid(state), 2002);
        assert.equal(waiting.pollUnsafe(), undefined);

        failing = undefined;
        yield* TestClock.adjust(HEARTBEAT_MS - 1);
        yield* Fiber.join(waiting);
        yield* active.release;
        assert.equal(holderPid(state), 2002);
        yield* replacement.release;
      }).pipe(
        Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
        Effect.scoped
      )
    );
  } finally {
    cleanup();
  }
});

test("a holder learns at its next heartbeat that its lease was taken or removed", async () => {
  const { cleanup, state } = fresh();

  try {
    await withTestClock(
      Effect.gen(function* lost() {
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
        plant(state, { pid: 3006 }, HEARTBEAT_MS);
        yield* TestClock.adjust(HEARTBEAT_MS);
        yield* Fiber.join(waiting);

        // Lost already: a later wait completes at once, and the release leaves the new holder's lease alone.
        yield* primary.lost(grant);
        yield* a.release;
        assert.equal(holderPid(state), 3006);

        rmSync(join(state, LEASE_FILE));

        const again = yield* beats.acquire;

        assert.ok(isGranted(again.outcome));

        const gone = yield* Effect.forkChild(primary.lost(again.outcome));

        yield* beats.firstBeatArmed;
        rmSync(join(state, LEASE_FILE));
        yield* TestClock.adjust(HEARTBEAT_MS);
        yield* Fiber.join(gone);
        yield* again.release;
      }).pipe(Effect.scoped)
    );
  } finally {
    cleanup();
  }
});

test("holder returns the first live foreign lease across covered roots and ignores this process's leftover", async () => {
  const { cleanup, dir, state } = fresh();
  const xdg = join(dir, "xdg");
  const defaultRoot = join(xdg, "opencode-directorate");

  try {
    await withTestClock(
      Effect.gen(function* inspectRoots() {
        const lease = yield* leaseFor(
          { DIRECTORATE_STATE_DIR: state, XDG_STATE_HOME: xdg },
          fakeProcess(1001)
        );

        assert.ok(Option.isNone(yield* lease.holder));
        plant(state, { host: "custom.example", pid: 3002 }, 0);
        assert.equal(Option.getOrUndefined(yield* lease.holder)?.pid, 3002);

        plant(defaultRoot, { host: "default.example", pid: 3001 }, 0);
        const first = Option.getOrUndefined(yield* lease.holder);
        assert.equal(first?.pid, 3001);
        assert.equal(first.host, "default.example");

        plant(defaultRoot, { pid: 1001 }, 0);
        assert.equal(Option.getOrUndefined(yield* lease.holder)?.pid, 3002);
        rmSync(join(state, LEASE_FILE));
        assert.ok(Option.isNone(yield* lease.holder));
      })
    );
  } finally {
    cleanup();
  }
});

test("a custom state root also takes the default root's lease, and a refusal keeps neither", async () => {
  const { cleanup, dir, state } = fresh();
  const xdg = join(dir, "xdg");
  const defaultRoot = join(xdg, "opencode-directorate");

  try {
    await runPromise(
      Effect.gen(function* coverage() {
        alive.add(1001);
        alive.add(2002);

        const custom = yield* leaseFor(
          { DIRECTORATE_STATE_DIR: state, XDG_STATE_HOME: xdg },
          fakeProcess(1001)
        );

        assert.deepEqual(custom.roots, [defaultRoot, state]);

        const a = yield* acquireIn(custom);

        assert.ok(isGranted(a.outcome));
        assert.equal(holderPid(defaultRoot), 1001);
        assert.equal(holderPid(state), 1001);

        // Another server with its own custom root still contends for the default root.
        const other = yield* leaseFor(
          { DIRECTORATE_STATE_DIR: join(dir, "other"), XDG_STATE_HOME: xdg },
          fakeProcess(2002)
        );

        const b = yield* acquireIn(other);

        assert.ok(isHeldElsewhere(b.outcome));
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
        assert.equal(existsSync(join(defaultRoot, LEASE_FILE)), false);
        yield* d.release;
        yield* c.release;
      })
    );
  } finally {
    cleanup();
  }
});

test.skipIf(process.platform === "win32")(
  "a real holder process refuses this one while alive or stopped, and its death frees the lease at once",
  async () => {
    const { cleanup, dir, state } = fresh();

    const env = {
      DIRECTORATE_STATE_DIR: state,
      XDG_STATE_HOME: join(dir, "xdg"),
    };

    try {
      const ready = Promise.withResolvers<unknown>();

      const child = Bun.spawn(
        [
          process.execPath,
          fileURLToPath(new URL("records-lease-holder.ts", import.meta.url)),
        ],
        {
          env: { ...process.env, ...env },
          ipc: ready.resolve,
          killSignal: "SIGKILL",
          stderr: "pipe",
          stdout: "pipe",
          timeout: 15_000,
        }
      );

      const output = Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);

      try {
        assert.equal(
          await Promise.race([
            ready.promise,
            child.exited.then(async (code) => {
              const [stdout, stderr] = await output;

              throw new Error(
                `holder exited before acquiring (${code}): ${stdout}${stderr}`
              );
            }),
          ]),
          "granted"
        );

        const refuse = () =>
          runPromise(
            Effect.gen(function* contender() {
              const lease = yield* leaseFor(env, nodeProcessIdentity);
              const { outcome } = yield* acquireScopedIn(lease);

              assert.ok(isHeldElsewhere(outcome));
              assert.equal(outcome.pid, child.pid);
            }).pipe(Effect.scoped)
          );

        await refuse();
        child.kill("SIGSTOP");

        // A successful kill(2) sends the signal; ps confirms the process has stopped.
        await runPromise(
          Effect.sync(() => {
            const status = Bun.spawnSync(
              ["/bin/ps", "-o", "stat=", "-p", String(child.pid)],
              { timeout: 1000 }
            );

            assert.ok(status.success, status.stderr.toString());

            return status.stdout.toString().trimStart().startsWith("T");
          }).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("5 millis"),
              until: Boolean,
            }),
            Effect.timeout("5 seconds")
          )
        );

        await refuse();
        child.kill("SIGKILL");
        await child.exited;
        assert.equal(child.signalCode, "SIGKILL");

        await runPromise(
          Effect.gen(function* takeOver() {
            const lease = yield* leaseFor(env, nodeProcessIdentity);
            const { outcome } = yield* acquireScopedIn(lease);

            assert.ok(isGranted(outcome));
            assert.equal(holderPid(state), process.pid);
          }).pipe(Effect.scoped)
        );
        assert.deepEqual(await output, ["", ""]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }

        await child.exited;
      }
    } finally {
      cleanup();
    }
  },
  20_000
);

test("a holding placed by one module copy outlives that copy's activation while another copy holds it: the heartbeat goes on, and the lease goes with the last copy's release", async () => {
  const { cleanup, state } = fresh();
  // A reload's copy of this module: its own classes and its own holding machine code, sharing only the registry.
  const copy = await loadCopy();

  try {
    await withTestClock(
      Effect.gen(function* handOff() {
        alive.add(1001);

        const placing = yield* server(state, 1001);

        const joining = yield* Effect.service(copy.ServerLease).pipe(
          Effect.provide(
            copy.ServerLease.layer.pipe(
              Layer.provide(Layer.merge(StateRoot.layer, fakeProcess(1001))),
              Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: state })
                )
              )
            )
          )
        );

        const beats = yield* heartbeatsIn(state, placing);
        const a = yield* beats.acquire;
        const b = yield* acquireScopedIn(joining);

        assert.ok(isGranted(a.outcome));
        assert.equal(Schema.is(copy.LeaseGranted)(b.outcome), true);
        assert.equal(
          Schema.is(copy.LeaseGranted)(b.outcome) ? b.outcome.token : "",
          a.outcome.token,
          "the other copy joined the same holding"
        );

        // The activation of the copy that placed it closes: the holding is not its.
        yield* a.release;
        assert.equal(holderPid(state), 1001, "never vacated");

        const file = join(state, LEASE_FILE);

        yield* beats.firstBeatArmed;
        yield* beats.nextBeat;
        yield* beats.nextBeat;

        assert.equal(
          statSync(file).mtimeMs,
          2 * HEARTBEAT_MS,
          "the heartbeat goes on"
        );

        yield* b.release;
        assert.equal(existsSync(file), false, "the last release vacates it");
      }).pipe(Effect.scoped)
    );
  } finally {
    cleanup();
  }
});

/** The holding this process keeps of `state`'s lease for `pid`, as every module copy finds it in the registry. */
const holdingAt = (state: string, pid: number) => {
  const registry: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for("@rc312/opencode-directorate/lease@1")
  )?.value;

  const key = `${pid}:${nodePath.resolve(state)}`;

  const holding =
    Predicate.isObject(registry) && Predicate.hasProperty(registry, key)
      ? registry[key]
      : undefined;

  return Predicate.isObject(holding) ? holding : undefined;
};

const registered = (state: string, pid: number) => {
  const holding = holdingAt(state, pid);

  const retain = Predicate.hasProperty(holding, "retain")
    ? holding.retain
    : undefined;

  return Predicate.isFunction(retain)
    ? Option.some(() => retain() === true)
    : Option.none<() => boolean>();
};

test(
  "native loss listeners unsubscribe, fire once on a lost lease, and are not notified by ordinary release",
  { timeout: 10_000 },
  async () => {
    const { cleanup, state } = fresh();
    const pid = 1001;
    const file = join(state, LEASE_FILE);
    const calls: string[] = [];

    try {
      await withTestClock(
        Effect.gen(function* listen() {
          const lease = yield* server(state, pid);
          const beats = yield* heartbeatsIn(state, lease);
          const active = yield* beats.acquire;
          assert.ok(isGranted(active.outcome));
          const holding = holdingAt(state, pid);
          const retain = Option.getOrThrow(registered(state, pid));
          assert.ok(
            Predicate.hasProperty(holding, "onLost") &&
              Predicate.isFunction(holding.onLost)
          );
          const unsubscribe = holding.onLost(() => calls.push("removed"));
          assert.ok(Predicate.isFunction(unsubscribe));
          unsubscribe();
          holding.onLost(() => calls.push("lost"));

          const waiting = yield* Effect.forkChild(lease.lost(active.outcome), {
            startImmediately: true,
          });

          yield* beats.firstBeatArmed;
          rmSync(file);
          yield* TestClock.adjust(HEARTBEAT_MS);
          yield* Fiber.join(waiting);
          assert.equal(
            retain(),
            false,
            "a terminal lost holding refuses retain"
          );
          assert.deepEqual(calls, ["lost"]);
          holding.onLost(() => calls.push("late"));
          assert.deepEqual(calls, ["lost", "late"]);
          yield* active.release;
          assert.deepEqual(calls, ["lost", "late"]);

          const ordinary = yield* acquireScopedIn(lease);
          assert.ok(isGranted(ordinary.outcome));
          const current = holdingAt(state, pid);
          assert.ok(
            Predicate.hasProperty(current, "onLost") &&
              Predicate.isFunction(current.onLost)
          );
          current.onLost(() => calls.push("ordinary release"));
          yield* ordinary.release;
          assert.deepEqual(calls, ["lost", "late"]);
          yield* lease.lost(ordinary.outcome);
        }).pipe(Effect.scoped)
      );
    } finally {
      cleanup();
    }
  }
);

test("pending placement shares one native holding and readiness waits for the actual link", async () => {
  const { cleanup, state } = fresh();
  const pid = 1001;
  const file = join(state, LEASE_FILE);

  try {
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

        const ready =
          Predicate.hasProperty(holding, "ready") &&
          Predicate.isFunction(holding.ready)
            ? holding.ready
            : undefined;

        const observed: unknown = ready?.();

        const other = yield* acquireScopedIn(lease).pipe(
          Effect.forkChild({ startImmediately: true })
        );

        const before = yield* Effect.promise(() =>
          Promise.race([Promise.resolve(observed), Promise.resolve("pending")])
        );

        const existing = existsSync(file);
        yield* Deferred.succeed(proceed, true);

        assert.ok(
          holding,
          "placement publishes the shared entry while the link is blocked"
        );
        assert.equal(
          before,
          "pending",
          "ready does not settle before placement"
        );
        assert.equal(existing, false);
        assert.ok(observed instanceof Promise);
        assert.equal(yield* Effect.promise(() => observed), true);
        const a = yield* Fiber.join(first);
        const b = yield* Fiber.join(other);
        assert.ok(isGranted(a.outcome) && isGranted(b.outcome));
        assert.equal(a.outcome.token, b.outcome.token);
        assert.equal(holdingAt(state, pid), holding);
        assert.equal(links, 1);
        assert.deepEqual(JSON.parse(readFileSync(file, "utf-8")), {
          acquiredAt: 0,
          host: hostname(),
          pid,
          token: a.outcome.token,
        });
        yield* a.release;
        assert.equal(holderPid(state), pid);
        yield* b.release;
        assert.ok(ready);
        assert.equal(
          yield* Effect.promise(() => Promise.resolve(ready())),
          false
        );
        assert.equal(existsSync(file), false);
      }).pipe(
        Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
        Effect.scoped
      )
    );
  } finally {
    cleanup();
  }
});

test("last release fences the native holding before vacate and waits for the file to be removed", async () => {
  const { cleanup, state } = fresh();
  const pid = 1001;
  const file = join(state, LEASE_FILE);

  try {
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
        assert.ok(existsSync(file));

        const done = yield* last.release.pipe(
          Effect.forkChild({ startImmediately: true })
        );

        const afterFence = holdingAt(state, pid);
        const accepted = retain();

        yield* Deferred.await(entered);
        const pending = done.pollUnsafe();
        const stillThere = existsSync(file);
        yield* Deferred.succeed(proceed, true);
        yield* Fiber.join(done);
        assert.equal(
          afterFence,
          undefined,
          "the last release forgets synchronously"
        );
        assert.equal(accepted, false, "last release fences further retain");
        assert.equal(
          pending,
          undefined,
          "release waits for the blocked vacate"
        );
        assert.equal(stillThere, true);
        assert.equal(moves, 1);
        assert.equal(existsSync(file), false);
      }).pipe(
        Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
        Effect.scoped
      )
    );
  } finally {
    cleanup();
  }
});

test("lease acquisition installs the native registry lazily and reuses its existing object", async () => {
  const { cleanup, dir, state } = fresh();
  const slot = Symbol.for("@rc312/opencode-directorate/lease@1");
  const saved = Object.getOwnPropertyDescriptor(globalThis, slot);
  const second = join(dir, "second");
  const pid = 1001;

  try {
    assert.ok(Reflect.deleteProperty(globalThis, slot));

    await runPromise(
      Effect.gen(function* registrySlot() {
        const first = yield* server(state, pid);
        const other = yield* server(second, pid);
        assert.equal(
          Object.getOwnPropertyDescriptor(globalThis, slot),
          undefined
        );

        const a = yield* acquireScopedIn(first);
        assert.ok(isGranted(a.outcome));
        const installed = Object.getOwnPropertyDescriptor(globalThis, slot);
        assert.ok(installed, "acquire installs the slot");
        assert.equal(installed.configurable, true);
        assert.equal(installed.enumerable, true);
        assert.equal(installed.writable, true);
        const current = holdingAt(state, pid);
        assert.ok(current);
        assert.deepEqual(Object.keys(current).toSorted(), [
          "onLost",
          "ready",
          "release",
          "released",
          "retain",
          "token",
        ]);

        const b = yield* acquireScopedIn(other);
        assert.ok(isGranted(b.outcome));
        assert.equal(
          Object.getOwnPropertyDescriptor(globalThis, slot)?.value,
          installed.value
        );
        assert.equal(holdingAt(state, pid), current);
        assert.ok(holdingAt(second, pid));
        yield* a.release;
        yield* b.release;
        assert.equal(
          Object.getOwnPropertyDescriptor(globalThis, slot)?.value,
          installed.value
        );
        assert.equal(holdingAt(state, pid), undefined);
        assert.equal(holdingAt(second, pid), undefined);
      }).pipe(Effect.scoped)
    );
  } finally {
    if (saved) {
      Object.defineProperty(globalThis, slot, saved);
    } else {
      Reflect.deleteProperty(globalThis, slot);
    }

    cleanup();
  }
});

test("releasing a lost holding cannot forget the fresh holding at the same registry key", async () => {
  const { cleanup, state } = fresh();
  const pid = 1001;
  const file = join(state, LEASE_FILE);

  try {
    await withTestClock(
      Effect.gen(function* replaceLost() {
        const service = yield* server(state, pid);
        const beats = yield* heartbeatsIn(state, service);
        const old = yield* beats.acquire;
        assert.ok(isGranted(old.outcome));
        const before = holdingAt(state, pid);
        assert.ok(before);
        const lost = yield* Effect.forkChild(service.lost(old.outcome));
        yield* beats.firstBeatArmed;
        rmSync(file);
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
        assert.equal(holderPid(state), pid);
        yield* renewed.release;
        assert.equal(holdingAt(state, pid), undefined);
        assert.equal(existsSync(file), false);
      }).pipe(Effect.scoped)
    );
  } finally {
    cleanup();
  }
});

test("a module copy that found the shared holding just before its last user let it go cannot retain it: the lease is vacated only on the last release, and that copy places a fresh one", async () => {
  const { cleanup, state } = fresh();
  // A reload's copy of this module, which joins the holding the first copy placed.
  const copy = await loadCopy();

  try {
    await runPromise(
      Effect.gen(function* letGo() {
        alive.add(1001);
        const file = join(state, LEASE_FILE);
        const real = yield* FileSystem.FileSystem;
        const firstStep = Promise.withResolvers<string>();
        const allowVacate = Promise.withResolvers<true>();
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
                  ? Effect.promise(() => allowVacate.promise).pipe(
                      Effect.andThen(real.rename(from, to)),
                      Effect.tap(() =>
                        Effect.sync(() => events.push("vacated"))
                      )
                    )
                  : real.rename(from, to),
            })
          )
        );

        const joining = yield* Effect.service(copy.ServerLease).pipe(
          Effect.provide(copy.ServerLease.layer),
          Effect.provideService(StateRoot, state),
          Effect.provide(fakeProcess(1001)),
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...real,
              makeDirectory: (path, options) =>
                Effect.sync(() => {
                  leaseAtFreshPlacement = existsSync(file);
                  events.push("placing");
                  firstStep.resolve("placing");
                }).pipe(Effect.andThen(real.makeDirectory(path, options))),
            })
          )
        );

        const a = yield* acquireIn(placing);
        assert.ok(isGranted(a.outcome));
        const holding = holdingAt(state, 1001);
        const retain = Option.getOrThrow(registered(state, 1001));
        assert.ok(
          Predicate.hasProperty(holding, "released") &&
            Predicate.isFunction(holding.released)
        );
        const { released } = holding;
        const runRelease = Effect.runForkWith(yield* Effect.context<never>());

        Object.defineProperties(holding, {
          released: {
            value: () => {
              firstStep.resolve("waiting");

              return released();
            },
          },
          retain: {
            value: () => {
              runRelease(a.release);
              const accepted = retain();

              if (accepted) {
                firstStep.resolve("retained");
              }

              return accepted;
            },
          },
        });

        const acquiring = yield* acquireScopedIn(joining).pipe(
          Effect.forkChild
        );

        const step = yield* Effect.promise(() => firstStep.promise).pipe(
          Effect.ensuring(Effect.sync(() => allowVacate.resolve(true)))
        );

        assert.notEqual(
          step,
          "retained",
          "a holding its last user let go is not retained: its lease is being vacated"
        );
        assert.equal(
          step,
          "waiting",
          "the joining copy waits before fresh placement"
        );

        const b = yield* Fiber.join(acquiring);
        assert.deepEqual(events, ["vacated", "placing"]);
        assert.equal(
          leaseAtFreshPlacement,
          false,
          "the last release vacated it"
        );

        assert.equal(Schema.is(copy.LeaseGranted)(b.outcome), true);
        assert.notEqual(
          Schema.is(copy.LeaseGranted)(b.outcome) ? b.outcome.token : "",
          a.outcome.token,
          "a fresh holding, not the one let go"
        );
        assert.equal(holderPid(state), 1001);

        yield* b.release;
        assert.equal(existsSync(join(state, LEASE_FILE)), false);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeFileSystem.layer,
            NodePath.layer,
            ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))
          )
        ),
        Effect.timeout("5 seconds")
      )
    );
  } finally {
    cleanup();
  }
});
