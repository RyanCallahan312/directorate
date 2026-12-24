import { afterEach, test } from "bun:test";
// Closing an activation or losing its lease while review receipts are being saved: the close waits
// for the commit, which is on disk for the next activation. The server lease
// is given up only after that commit, and past the close's 30-second cap the old writer keeps its review until it lands.
import assert from "node:assert/strict";
import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Struct,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Latch,
  Layer,
  Path,
  Queue,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";

import { nodeLayer } from "../../src/platform/platform.ts";
import { ProcessIdentity } from "../../src/platform/process-identity.ts";
import { ServerLease } from "../../src/records/lease.ts";
import { StateRoot } from "../../src/records/state-root.ts";
import { runScoped } from "../effect-test.ts";
import { isolatedEnv } from "../env.ts";
import {
  globalSettings,
  harness,
  orTestEnd,
  reload,
  repo,
  sealOf,
  settled,
  state,
  stateConfig,
} from "../harness.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";
import { readSealJson } from "../plugin-support.ts";
import {
  isLeaseHeldElsewhere,
  leaseFileAt,
  reviewClaimKey,
  reviewHolder,
  useProcessClaims,
  writerCapabilities,
} from "../process-claims.ts";

afterEach(verifyLogs);

/** A filesystem that, once armed, holds the next rename onto seal.json until released. */
const holdingCommits = () => {
  let armed = false;
  const entered = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();

  const layer = Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* holdingFileSystem() {
      const fs = yield* FileSystem.FileSystem;
      const files = yield* Path.Path;

      return {
        ...fs,
        rename: (from: string, to: string) =>
          armed && files.basename(to) === "seal.json"
            ? Effect.sync(() => {
                armed = false;
              }).pipe(
                Effect.andThen(Deferred.succeed(entered, true)),
                Effect.andThen(orTestEnd(Deferred.await(release))),
                Effect.andThen(fs.rename(from, to))
              )
            : fs.rename(from, to),
      };
    })
  ).pipe(Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)));

  return {
    arm: () => {
      armed = true;
    },
    entered: async () => await runPromise(Deferred.await(entered)),
    layer,
    release: async () => await runPromise(Deferred.succeed(release, true)),
  };
};

const reviewDiff = async (
  h: Awaited<ReturnType<typeof harness>>,
  seal: string
) => await h.call("directorate_diff", { seal });

const assertCloseWaitsForCommit = async (closing: Promise<void>) => {
  const status = await runPromise(
    Effect.promise(async () => {
      await closing;
    }).pipe(
      Effect.as("closed"),
      Effect.timeoutOrElse({
        duration: "15 millis",
        orElse: () => Effect.succeed("waiting"),
      })
    )
  );

  assert.equal(status, "waiting", "the close waits for the commit in flight");
};

test("closing an activation mid receipt commit waits for it, and the next activation reads it settled", async () => {
  const fs = holdingCommits();
  const dir = repo();

  const h = await harness(
    dir,
    "pair-close",
    runPromise,
    undefined,
    undefined,
    fs.layer
  );

  const sealed = await h.call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  fs.arm();
  const diffing = reviewDiff(h, seal);
  await fs.entered();

  const closing = runPromise(Scope.close(h.scope, Exit.void));

  await assertCloseWaitsForCommit(closing);

  await fs.release();
  await closing;
  const diff = await diffing;
  assert.match(diff.content, /export const b = 2/u);
  const stored = await runScoped(readSealJson(seal));
  assert.ok(stored.regions.every((region) => region.ownerRead !== undefined));
  assert.equal(
    await Bun.file(path.join(state, seal, "commit.json")).exists(),
    false,
    "the pair is settled"
  );

  const reloaded = await reload(h);
  assert.deepEqual(await runScoped(readSealJson(seal)), stored);
  await reviewDiff(reloaded, seal);
  assert.deepEqual(await runScoped(readSealJson(seal)), stored);
});

/** Another OpenCode server process on this host, sharing this file's state root: it judges this process alive. */
const otherServer = ServerLease.layer.pipe(
  Layer.provide(
    Layer.merge(
      StateRoot.layer,
      Layer.effect(
        ProcessIdentity,
        Effect.map(Effect.service(ProcessIdentity), (identity) =>
          ProcessIdentity.of({
            ...identity,
            isAlive: () => Effect.succeed(true),
            pid: process.pid + 1_000_000,
          })
        )
      )
    )
  ),
  Layer.provide(nodeLayer),
  Layer.provide(stateConfig)
);

/** What the other server's attempt to take the lease gets; a grant is given back at once. */
const otherServerTakes = async () =>
  await runPromise(
    Effect.scoped(
      Effect.flatMap(Effect.service(ServerLease), (lease) => lease.acquire)
    ).pipe(Effect.provide(otherServer))
  );

const leaseFile = leaseFileAt(state);

test("closing the last activation mid commit keeps the server lease until the commit lands: another server is refused meanwhile", async () => {
  const fs = holdingCommits();
  const dir = repo();

  const h = await harness(
    dir,
    "lease-close",
    runPromise,
    undefined,
    undefined,
    fs.layer
  );

  const sealed = await h.call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  fs.arm();
  const diffing = reviewDiff(h, seal);
  await fs.entered();

  const closing = runPromise(Scope.close(h.scope, Exit.void));

  await assertCloseWaitsForCommit(closing);
  assert.ok(
    await Bun.file(leaseFile).exists(),
    "the lease stays while a writer commits"
  );

  const taken = await otherServerTakes();

  assert.ok(isLeaseHeldElsewhere(taken), "another server is refused");
  assert.equal(taken.pid, process.pid);

  await fs.release();
  await closing;
  const diff = await diffing;
  assert.match(diff.content, /export const b = 2/u);
  assert.equal(
    await Bun.file(leaseFile).exists(),
    false,
    "given up once the writer stopped"
  );
});

/** Signal only once the 30-second cap is registered on the virtual clock. */
const watchCloseCap = Effect.gen(function* watchCloseCap() {
  const clock = yield* Clock.Clock;
  const context = yield* Effect.context();
  const cap = yield* Latch.make();
  let watching = false;

  const run = Effect.runPromiseWith(
    Context.add(
      context,
      Clock.Clock,
      Struct.assign(clock, {
        sleep: Effect.fnUntraced(function* sleepAtCap(
          duration: Duration.Duration
        ) {
          if (!watching || Duration.toMillis(duration) !== 30_000) {
            return yield* clock.sleep(duration);
          }

          watching = false;

          const sleeping = yield* Effect.forkChild(clock.sleep(duration), {
            startImmediately: true,
          });

          yield* cap.open;
          yield* Fiber.join(sleeping);

          return yield* Effect.undefined;
        }),
      })
    )
  );

  return {
    arm: () => {
      watching = true;
    },
    registered: async () => {
      await run(cap.await);
    },
    run,
  };
});

test("past the close's 30-second cap a replacement activation cannot become the review's writer until the old commit lands, and does right after", async () => {
  expectWarnings(/closing the mailroom took longer than 30 seconds/u);

  await runPromise(
    Effect.gen(function* overCap() {
      yield* TestClock.setTime(
        yield* TestClock.withLive(Clock.currentTimeMillis)
      );
      const cap = yield* watchCloseCap;
      const { run } = cap;

      const adjust = async (duration: Duration.Input) => {
        await run(TestClock.adjust(duration));
      };

      yield* Effect.promise(async () => {
        const fs = holdingCommits();
        const dir = repo();

        const h = await harness(
          dir,
          "over-cap",
          run,
          undefined,
          undefined,
          fs.layer
        );

        await settled(adjust);

        const sealed = await h.call("directorate_seal", {
          mode: "standard",
          target: { kind: "local" },
        });

        const seal = sealOf(sealed.content);

        fs.arm();
        const diffing = reviewDiff(h, seal);
        await fs.entered();

        const before = await reviewHolder(seal);
        assert.ok(before, "the review's writer runs in the old activation");

        cap.arm();
        const closing = run(Scope.close(h.scope, Exit.void));
        await cap.registered();
        await adjust("30 seconds");
        await closing;

        assert.deepEqual(
          await reviewHolder(seal),
          before,
          "the old writer keeps the review past the cap"
        );

        const successor = await harness(
          dir,
          "over-cap",
          run,
          undefined,
          undefined,
          fs.layer
        );

        await assert.rejects(
          successor.call("directorate_diff", { seal }),
          /writer|claim|held/iu
        );
        assert.deepEqual(await reviewHolder(seal), before);

        await fs.release();
        const diff = await diffing;
        assert.match(diff.content, /export const b = 2/u);
        await settled(adjust);
        await successor.call("directorate_diff", { seal });

        const after = await reviewHolder(seal);

        assert.ok(after, "the replacement is the writer now");
        assert.notEqual(after.epoch, before.epoch);
      });
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("a server that loses its lease mid commit stands by within 30 seconds, while the review keeps its writer until the commit lands", async () => {
  expectWarnings(
    /this server lost its lease/u,
    /standing down took longer than 30 seconds/u
  );

  await runPromise(
    Effect.gen(function* deposed() {
      yield* TestClock.setTime(
        yield* TestClock.withLive(Clock.currentTimeMillis)
      );
      const cap = yield* watchCloseCap;
      const { run } = cap;
      const files = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;

      const adjust = async (duration: Duration.Input) => {
        await run(TestClock.adjust(duration));
      };

      yield* Effect.promise(async () => {
        const fs = holdingCommits();
        const dir = repo();

        const h = await harness(
          dir,
          "depose-cap",
          run,
          undefined,
          undefined,
          fs.layer
        );

        await settled(adjust);

        const sealed = await h.call("directorate_seal", {
          mode: "standard",
          target: { kind: "local" },
        });

        const seal = sealOf(sealed.content);

        fs.arm();
        const diffing = reviewDiff(h, seal);
        await fs.entered();

        const writer = await reviewHolder(seal);
        assert.ok(writer);

        // Someone removed this server's lease: the next heartbeat finds it gone, and the activation stands down.
        const leaseRoots = [
          paths.join(
            isolatedEnv(state, globalSettings).XDG_STATE_HOME,
            "opencode-directorate"
          ),
          state,
        ];

        await runPromise(
          Effect.forEach(
            leaseRoots,
            (root) => files.remove(leaseFileAt(root), { force: true }),
            { concurrency: 1, discard: true }
          )
        );

        cap.arm();
        await adjust("15 seconds");
        await cap.registered();
        await adjust("30 seconds");

        // The Station waited at most 30 seconds for the writers: it stands by, though one still commits.
        await assert.rejects(
          h.call("directorate_ledger_list", {}),
          /lost its lease\); this server stays on standby/u
        );
        assert.deepEqual(
          await reviewHolder(seal),
          writer,
          "the writer keeps its review until its commit lands"
        );

        const key = reviewClaimKey(seal);

        await runPromise(
          useProcessClaims((claims) =>
            Effect.gen(function* awaitRelease() {
              const heard = yield* claims.subscribe(key);

              yield* Effect.promise(async () => await fs.release());
              const diff = yield* Effect.promise(async () => await diffing);
              assert.match(diff.content, /export const b = 2/u);

              // The command's answer is not the Pump's claim release.
              yield* orTestEnd(
                Queue.take(heard).pipe(
                  Effect.andThen(claims.holderOf(key)),
                  Effect.repeat({ until: (holder) => holder === undefined })
                )
              );
              assert.equal(
                yield* claims.holderOf(key),
                undefined,
                "then it lets go"
              );
            }).pipe(Effect.scoped)
          ).pipe(Effect.provide(writerCapabilities))
        );
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(TestClock.layer(), NodeFileSystem.layer, NodePath.layer)
      )
    )
  );
});
