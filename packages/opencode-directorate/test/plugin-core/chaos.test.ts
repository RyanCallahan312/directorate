// Closing an activation, or losing its lease, in the middle of a pair commit (seal.json and ledger.json through commit.json): the close waits
// for the commit, which is never torn; what was committed is on disk for the next activation, settled. The server lease
// is given up only after that commit, and past the close's 30-second cap the old writer keeps its review until it lands.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Schema,
  Scope,
} from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { reviewClaim } from "../../src/platform/claims.ts";
import { nodeLayer } from "../../src/platform/platform.ts";
import { ProcessIdentity } from "../../src/platform/process-identity.ts";
import { ServerLease } from "../../src/records/lease.ts";
import { LEASE_FILE } from "../../src/records/lease/file.ts";
import { HeldElsewhere } from "../../src/records/lease/protocol.ts";
import { StateRoot } from "../../src/records/state-root.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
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
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";

afterEach(verifyLogs);

/** A filesystem that, once armed, holds the next rename onto a commit.json until released. */
const holdingCommits = () => {
  let armed = false;
  const entered = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();

  const layer = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(Effect.service(FileSystem.FileSystem), (fs) => ({
      ...fs,
      rename: (from: string, to: string) =>
        armed && path.basename(to) === "commit.json"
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

const RefreshesSchema = Schema.fromJsonString(
  Schema.Struct({ refreshes: Schema.optional(Schema.Finite) })
);

test("closing an activation mid pair commit waits for it: the commit lands whole, and the next activation reads it settled", async () => {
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

  // The code moved: re-containing it writes the seal and the ledger together.
  writeFileSync(path.join(dir, "src/b.ts"), "export const b = 3\n");

  fs.arm();
  const refreshing = h.call("directorate_refresh", { seal });
  await fs.entered();

  const closing = runPromise(Scope.close(h.scope, Exit.void));

  assert.equal(
    await Promise.race([
      closing.then(() => "closed"),
      delay(50, "waiting", { ref: false }),
    ]),
    "waiting",
    "the close waits for the commit in flight"
  );

  await fs.release();
  await closing;
  const refreshed = await refreshing;
  assert.match(refreshed.content, /Re-contained/u);

  const stored = Schema.decodeSync(RefreshesSchema)(
    readFileSync(path.join(state, seal, "seal.json"), "utf-8")
  );

  assert.equal(stored.refreshes, 1, "the committed seal is on disk");
  assert.equal(
    existsSync(path.join(state, seal, "commit.json")),
    false,
    "the pair is settled"
  );

  // The next activation reads the committed review: a second re-containment is refused.
  const reloaded = await reload(h);
  await assert.rejects(
    reloaded.call("directorate_refresh", { seal }),
    /already re-contained once/u
  );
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

const leaseFile = path.join(state, LEASE_FILE);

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

  writeFileSync(path.join(dir, "src/b.ts"), "export const b = 4\n");

  fs.arm();
  const refreshing = h.call("directorate_refresh", { seal });
  await fs.entered();

  const closing = runPromise(Scope.close(h.scope, Exit.void));

  assert.equal(
    await Promise.race([
      closing.then(() => "closed"),
      delay(50, "waiting", { ref: false }),
    ]),
    "waiting",
    "the close waits for the commit in flight"
  );
  assert.ok(existsSync(leaseFile), "the lease stays while a writer commits");

  const taken = await otherServerTakes();

  assert.ok(taken instanceof HeldElsewhere, "another server is refused");
  assert.equal(taken.pid, process.pid);

  await fs.release();
  await closing;
  const refreshed = await refreshing;
  assert.match(refreshed.content, /Re-contained/u);
  assert.equal(
    existsSync(leaseFile),
    false,
    "given up once the writer stopped"
  );
});

/** Who holds `seal`'s review writer now, if anyone. */
const reviewHolder = (seal: string) =>
  runPromise(
    useProcessClaims((claims) =>
      claims.holderOf(reviewClaim(SealIdSchema.make(seal)))
    ).pipe(Effect.provide(writerCapabilities))
  );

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

        writeFileSync(path.join(dir, "src/b.ts"), "export const b = 5\n");

        fs.arm();
        const refreshing = h.call("directorate_refresh", { seal });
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

        // The replacement boots and adopts the review: it waits for the old writer to step down.
        const successor = await harness(
          dir,
          "over-cap",
          run,
          undefined,
          undefined,
          fs.layer
        );

        const diffing = successor.call("directorate_diff", { seal });

        assert.equal(
          await Promise.race([
            diffing.then(() => "ran"),
            delay(50, "waiting", { ref: false }),
          ]),
          "waiting",
          "no second writer while the old commit is in flight"
        );
        assert.deepEqual(await reviewHolder(seal), before);

        await fs.release();
        const refreshed = await refreshing;
        assert.match(refreshed.content, /Re-contained/u);
        await diffing;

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

        writeFileSync(path.join(dir, "src/b.ts"), "export const b = 6\n");

        fs.arm();
        const refreshing = h.call("directorate_refresh", { seal });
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
          rmSync(path.join(root, LEASE_FILE), { force: true });
        }

        await adjust("15 seconds");
        await delay(200);
        await adjust("30 seconds");
        await delay(20);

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

        const key = reviewClaim(SealIdSchema.make(seal));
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
          const refreshed = await refreshing;
          assert.match(refreshed.content, /Re-contained/u);
          // The refresh's answer is not the Pump's claim release.
          await releasable(released.promise);
          assert.equal(await reviewHolder(seal), undefined, "then it lets go");
        } finally {
          unsubscribe();
        }
      });
    }).pipe(Effect.provide(TestClock.layer()))
  );
});
