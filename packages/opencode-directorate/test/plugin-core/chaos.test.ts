import { afterEach, test } from "bun:test";
// Closing an activation or losing its lease while review receipts are being saved: the close waits
// for the commit, which is on disk for the next activation. The server lease
// is given up only after that commit, and past the close's 30-second cap the old writer keeps its review until it lands.
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Deferred, Effect, Exit, FileSystem, Layer, Scope } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { nodeLayer } from "../../src/platform/platform.ts";
import { ProcessIdentity } from "../../src/platform/process-identity.ts";
import { ServerLease } from "../../src/records/lease.ts";
import { StateRoot } from "../../src/records/state-root.ts";
import { isolatedEnv } from "../env.ts";
import {
  globalSettings,
  harness,
  orTestEnd,
  releasable,
  reload,
  repo,
  sealOf,
  settled,
  state,
  stateConfig,
} from "../harness.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";
import { sealJson } from "../plugin-support.ts";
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
    Effect.map(Effect.service(FileSystem.FileSystem), (fs) => ({
      ...fs,
      rename: (from: string, to: string) =>
        armed && path.basename(to) === "seal.json"
          ? Effect.sync(() => {
              armed = false;
            }).pipe(
              Effect.andThen(Deferred.succeed(entered, true)),
              Effect.andThen(orTestEnd(Deferred.await(release))),
              Effect.andThen(fs.rename(from, to))
            )
          : fs.rename(from, to),
    }))
  ).pipe(Layer.provide(NodeFileSystem.layer));

  return {
    arm: () => {
      armed = true;
    },
    entered: () => runPromise(Deferred.await(entered)),
    layer,
    release: () => runPromise(Deferred.succeed(release, true)),
  };
};

const reviewDiff = (h: Awaited<ReturnType<typeof harness>>, seal: string) =>
  h.call("directorate_diff", { seal });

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
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  fs.arm();
  const diffing = reviewDiff(h, seal);
  await fs.entered();

  const closing = runPromise(Scope.close(h.scope, Exit.void));

  assert.equal(
    await Promise.race([
      closing.then(() => "closed"),
      delay(15, "waiting", { ref: false }),
    ]),
    "waiting",
    "the close waits for the commit in flight"
  );

  await fs.release();
  await closing;
  const diff = await diffing;
  assert.match(diff.content, /export const b = 2/u);
  const stored = sealJson(seal);
  assert.ok(stored.regions.every((region) => region.ownerRead));
  assert.equal(
    existsSync(path.join(state, seal, "commit.json")),
    false,
    "the pair is settled"
  );

  const reloaded = await reload(h);
  assert.deepEqual(sealJson(seal), stored);
  await reviewDiff(reloaded, seal);
  assert.deepEqual(sealJson(seal), stored);
});

/** Another OpenCode server process on this host, sharing this file's state root: it judges this process alive. */
const otherServer = ServerLease.layer.pipe(
  Layer.provide(
    Layer.merge(
      StateRoot.layer,
      Layer.succeed(
        ProcessIdentity,
        ProcessIdentity.of({
          isAlive: () => Effect.succeed(true),
          pid: process.pid + 1_000_000,
        })
      )
    )
  ),
  Layer.provide(nodeLayer),
  Layer.provide(stateConfig)
);

/** What the other server's attempt to take the lease gets; a grant is given back at once. */
const otherServerTakes = () =>
  runPromise(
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
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  fs.arm();
  const diffing = reviewDiff(h, seal);
  await fs.entered();

  const closing = runPromise(Scope.close(h.scope, Exit.void));

  assert.equal(
    await Promise.race([
      closing.then(() => "closed"),
      delay(15, "waiting", { ref: false }),
    ]),
    "waiting",
    "the close waits for the commit in flight"
  );
  assert.ok(existsSync(leaseFile), "the lease stays while a writer commits");

  const taken = await otherServerTakes();

  assert.ok(isLeaseHeldElsewhere(taken), "another server is refused");
  assert.equal(taken.pid, process.pid);

  await fs.release();
  await closing;
  const diff = await diffing;
  assert.match(diff.content, /export const b = 2/u);
  assert.equal(
    existsSync(leaseFile),
    false,
    "given up once the writer stopped"
  );
});

test("past the close's 30-second cap a replacement activation cannot become the review's writer until the old commit lands, and does right after", () => {
  expectWarnings(/closing the mailroom took longer than 30 seconds/u);

  return runPromise(
    Effect.gen(function* overCap() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context<never>();

      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.runPromiseWith(context)(effect);

      const adjust = (duration: Duration.Input) =>
        run(TestClock.adjust(duration));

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
          mode: "default",
          target: { kind: "local" },
        });

        const seal = sealOf(sealed.content);

        fs.arm();
        const diffing = reviewDiff(h, seal);
        await fs.entered();

        const before = await reviewHolder(seal);
        assert.ok(before, "the review's writer runs in the old activation");

        const closing = run(Scope.close(h.scope, Exit.void));
        await delay(20);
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

test("a server that loses its lease mid commit stands by within 30 seconds, while the review keeps its writer until the commit lands", () => {
  expectWarnings(
    /this server lost its lease/u,
    /standing down took longer than 30 seconds/u
  );

  return runPromise(
    Effect.gen(function* deposed() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context<never>();
      const runSync = Effect.runSyncWith(context);

      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.runPromiseWith(context)(effect);

      const adjust = (duration: Duration.Input) =>
        run(TestClock.adjust(duration));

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
          mode: "default",
          target: { kind: "local" },
        });

        const seal = sealOf(sealed.content);

        fs.arm();
        const diffing = reviewDiff(h, seal);
        await fs.entered();

        const writer = await reviewHolder(seal);
        assert.ok(writer);

        // Someone removed this server's lease: the next heartbeat finds it gone, and the activation stands down.
        for (const root of [
          path.join(
            isolatedEnv(state, globalSettings).XDG_STATE_HOME,
            "opencode-directorate"
          ),
          state,
        ]) {
          rmSync(leaseFileAt(root), { force: true });
        }

        await adjust("15 seconds");
        await delay(25);
        await adjust("30 seconds");
        await delay(5);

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
        const released = Promise.withResolvers<true>();

        const unsubscribe = await runPromise(
          useProcessClaims((claims) =>
            claims.subscribe(key, () => {
              if (runSync(claims.holderOf(key)) === undefined) {
                released.resolve(true);
              }
            })
          ).pipe(Effect.provide(writerCapabilities))
        );

        try {
          await fs.release();
          const diff = await diffing;
          assert.match(diff.content, /export const b = 2/u);
          // The command's answer is not the Pump's claim release.
          await releasable(released.promise);
          assert.equal(await reviewHolder(seal), undefined, "then it lets go");
        } finally {
          unsubscribe();
        }
      });
    }).pipe(Effect.provide(TestClock.layer()))
  );
});
