import { test } from "bun:test";
// The test harness's own guarantees: two Location activations share one state root and one host store, and a reload,
// with or without overlap, hands a review to the activation that replaces the old one. The fake host's doubles are
// pinned here through an activation that captures the host instead of running the plugin: what each read, write and
// admission does, how a test holds them, and that a hold the test never let go of is released at its end.
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import path from "node:path";

import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import {
  Schema,
  Bytes,
  Cause,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Latch,
  Layer,
  Option,
  Path,
  Predicate,
  Queue,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import { ActivationIdSchema } from "../src/platform/activation-id.ts";
import { bulletinTable } from "../src/platform/claims/change-bulletin.ts";
import { ClaimKeySchema } from "../src/platform/claims/claim-key.ts";
import { claimsTable } from "../src/platform/claims/claims-table.ts";
import { HostLocationKeySchema } from "../src/platform/host/records.ts";
import { inspection } from "../src/platform/mailroom/inspect.ts";
import { permitsTable } from "../src/platform/permits.ts";
import {
  nodeProcessIdentity,
  ProcessIdentity,
} from "../src/platform/process-identity.ts";
import { tapsTable } from "../src/platform/station/taps.ts";
import { LEASE_FILE, openLeaseFile } from "../src/records/lease/file.ts";
import { openHolding } from "../src/records/lease/holding.ts";
import { holdingKey } from "../src/records/lease/registry.ts";
import { heldEventBus, hostWorld } from "./blackbox/fake-host.ts";
import {
  cachedGitSpawnerLayer,
  trackedGitSpawnerLayer,
} from "./cached-git-spawner.ts";
import {
  makeScratchDir,
  readText,
  runScoped,
  scopedTest,
  scopedTestWith,
  writeTree,
} from "./effect-test.ts";
import { fixtureGit, initFixtureRepo, repoTemplate } from "./git-fixture.ts";
import { nothingLive, verifyGlobals } from "./globals.ts";
import {
  blockedWaits,
  checkpoints,
  eventBus,
  harness,
  HarnessWatchdogError,
  present,
  registerHarnessAfterEach,
  reload,
  repo,
  runEach,
  sealOf,
  settleOnClock,
  settled,
  state,
  testWorld,
  twoLocations,
} from "./harness.ts";
import type { Harness, HostContext, HostWorld } from "./harness.ts";
import { hostResult, testFailure } from "./host-failure.ts";
import {
  expectWarnings,
  runPromise,
  runPromiseExit,
  testSignal,
} from "./logs.ts";
import { probeSync } from "./process.ts";

test("scopedTest provides the platform and removes scratch files after success", async () => {
  const dir = await scopedTest(function* writeScratchTree() {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const identity = yield* ProcessIdentity;
    const root = yield* makeScratchDir("directorate-");
    const bytes = new Uint8Array([0, 255]);

    assert.equal(yield* identity.isAlive(identity.pid), true);
    yield* writeTree(root, {
      "nested/hello.txt": "hello",
      "binary/data.bin": bytes,
    });
    assert.equal(
      yield* readText(paths.join(root, "nested/hello.txt")),
      "hello"
    );
    const binary = yield* fs.readFile(paths.join(root, "binary/data.bin"));
    assert.deepEqual([...binary], [...bytes]);

    return root;
  })();

  await runScoped(
    Effect.gen(function* verifyScratchCleanup() {
      const fs = yield* FileSystem.FileSystem;
      assert.equal(yield* fs.exists(dir), false);
    })
  );
});

test("scopedTest removes the scratch directory after a failure", async () => {
  let dir: string | undefined;
  const failure = "scoped test failed";

  await assert.rejects(
    scopedTest(function* failAfterAcquiringScratch() {
      const fs = yield* FileSystem.FileSystem;
      dir = yield* makeScratchDir("directorate-");
      assert.equal(yield* fs.exists(dir), true);

      return yield* Effect.fail(failure);
    }),
    (reason: string) => reason === failure
  );

  const root = present(dir);
  await runScoped(
    Effect.gen(function* verifyFailedScratchCleanup() {
      const fs = yield* FileSystem.FileSystem;
      assert.equal(yield* fs.exists(root), false);
    })
  );
});

class FixtureDirectory extends Context.Service<FixtureDirectory, string>()(
  "test/FixtureDirectory"
) {}

const fixtureDirectoryLayer = Layer.effect(
  FixtureDirectory,
  makeScratchDir("directorate-")
);

test(
  "scopedTestWith builds the supplied layer with platform services",
  scopedTestWith(fixtureDirectoryLayer)(function* checkFixtureDirectory() {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* FixtureDirectory;

    assert.equal(yield* fs.exists(dir), true);
  })
);

const leakOwner = ActivationIdSchema.make("leak-owner");
const leakClaim = ClaimKeySchema.make("review:leak-test");
const leakLocation = HostLocationKeySchema.make("leak-location");

const leakCases = [
  {
    family: "bulletin",
    id: leakClaim,
    count: 2,
    install: async () => {
      const first = await runPromise(Queue.sliding<true>(1));
      const second = await runPromise(Queue.sliding<true>(1));
      bulletinTable().set(leakClaim, new Set([first, second]));
    },
  },
  {
    family: "claims",
    id: `holders: ${leakClaim}`,
    count: 1,
    install: () => {
      claimsTable().holders.set(leakClaim, leakOwner);
    },
  },
  {
    family: "inspection",
    id: leakOwner,
    count: 1,
    install: () => {
      inspection().settled.set(leakOwner, () => true);
    },
  },
  {
    family: "permits",
    id: "leak-lock",
    count: 3,
    install: () => {
      permitsTable().set("leak-lock", {
        permit: Semaphore.makeUnsafe(1),
        users: 3,
      });
    },
  },
  {
    family: "taps",
    id: leakLocation,
    count: 2,
    install: () => {
      tapsTable().set(leakLocation, [leakOwner, leakOwner]);
    },
  },
];

const reportsLeak =
  (family: string, id: string, count: number) => (error: Error) => {
    const prefix = `${family}: `;

    const line = error.message
      .split("\n")
      .find((text) => text.startsWith(prefix));

    assert.ok(line !== undefined && line !== "", error.message);

    const entry = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.Struct({ id: Schema.String, count: Schema.Finite })
      )
    )(line.slice(prefix.length));

    assert.equal(entry.id, id);
    assert.equal(entry.count, count);

    return true;
  };

for (const { family, id, count, install } of leakCases) {
  test(`global verification reports ${family} resource multiplicity and cleans it`, async () => {
    await Promise.resolve().then(install);
    await assert.rejects(verifyGlobals, reportsLeak(family, id, count));
    assert.ok(nothingLive());
  });
}

test("global verification reports retained lease users and releases the on-disk lease", async () => {
  const root = mkdtempSync(path.join(state, "leak-lease-"));
  const { pid } = process;

  try {
    const file = await runPromise(
      openLeaseFile.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeFileSystem.layer,
            NodePath.layer,
            nodeProcessIdentity
          )
        )
      )
    );

    const { holding, placed } = await runPromise(openHolding(root, pid, file));

    assert.deepEqual(await runPromise(placed), Option.none());
    assert.ok(holding.retain());
    assert.ok(statSync(path.join(root, LEASE_FILE)).isFile());

    await assert.rejects(
      verifyGlobals,
      reportsLeak("lease", holdingKey(pid, root), 2)
    );
    assert.equal(
      statSync(path.join(root, LEASE_FILE), { throwIfNoEntry: false }),
      undefined
    );
    assert.ok(nothingLive());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failing finalizer and log assertion still close the next scope and clear leaks", async () => {
  const first = await harness(repo());
  const second = await harness(repo());
  const original = new Error("first finalizer failed");
  let secondClosed = false;
  await runPromise(
    Scope.addFinalizer(
      first.scope,
      Effect.sync(() => {
        throw original;
      })
    )
  );
  await runPromise(
    Scope.addFinalizer(
      second.scope,
      Effect.sync(() => {
        secondClosed = true;
      })
    )
  );
  inspection().settled.set(leakOwner, () => true);
  expectWarnings(/missing warning for harness self-test/u);

  const hooks: (() => void | Promise<void>)[] = [];
  registerHarnessAfterEach((hook) => {
    hooks.push(hook);
  });
  assert.equal(hooks.length, 1);

  await assert.rejects(
    Promise.resolve().then(present(hooks[0])),
    (error: AggregateError) => {
      assert.ok(Schema.is(Schema.instanceOf(AggregateError))(error));
      assert.equal(error.errors[0], original);
      assert.match(error.message, /the test logged a warning/u);
      reportsLeak("inspection", leakOwner, 1)(error);

      return true;
    }
  );
  assert.equal(secondClosed, true);
  assert.ok(nothingLive());
});

const seal = async (h: Harness) => {
  const sealed = await h.call("directorate_seal", {
    mode: "standard",
    target: { kind: "auto" },
  });

  return sealOf(sealed.content);
};

test("two Location activations share the state root and the host store: each lists the other's review", async () => {
  const { first, second } = await twoLocations(repo(), repo());
  const id = await seal(first);

  assert.notEqual(first.S("lead"), second.S("lead"), "their sessions differ");
  assert.notEqual(first.scope, second.scope, "each has its own scope");

  // The second activation reads the first's review from the shared state root.
  const listed = await second.call("directorate_ledger_list", { seal: id });

  assert.match(listed.content, new RegExp(`^seal ${id} · standard`, "u"));
  assert.match(listed.content, /No entries\./u);
});

test("a reload closes the old activation and the new one resumes its review; an overlapping one is built first", async () => {
  const h = await harness(repo(), "harness-reload");
  const id = await seal(h);
  const reloaded = await reload(h);

  assert.notEqual(reloaded.scope, h.scope);

  const read = await reloaded.call("directorate_ledger_list", { seal: id });

  assert.match(read.content, new RegExp(`^seal ${id} · standard`, "u"));

  const overlapped = await reload(reloaded, true);
  const again = await overlapped.call("directorate_ledger_list", { seal: id });

  assert.equal(again.content, read.content);
});

test("ending a test cancels its wait for quiescence", async () => {
  const controller = new AbortController();
  const waiting = settled(undefined, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
});

test("the harness acknowledges an interrupted held event on the following pull", async () => {
  const bus = eventBus(() => 1);
  const head = Stream.runHead(bus.subscribe());
  const first = bus.holdNext();
  const stop = new AbortController();
  const interrupted = Effect.runPromiseExit(head, { signal: stop.signal });
  const following = new AbortController();
  const raw = { created: Number.NaN, data: { signed: -0 }, type: "arbitrary" };
  const emit = bus.emit(raw);

  try {
    await first.entered;
    assert.equal(
      await pending(emit),
      true,
      "the held pull did not acknowledge itself"
    );
    stop.abort();
    const exit = await interrupted;
    assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));

    const second = bus.holdNext();

    try {
      const received = Effect.runPromiseExit(head, {
        signal: following.signal,
      });

      bus.post(raw);
      await second.entered;
      assert.equal(
        await pending(emit),
        false,
        "the following pull acknowledged the interrupted held event"
      );
      second.release();
      assert.deepEqual(await received, Exit.succeed(Option.some(raw)));
      await emit;
    } finally {
      following.abort();
      second.release();
    }
  } finally {
    stop.abort();
    first.release();
  }
});

test("held event bus: explicit release delivers first and acknowledges only on the following pull", async () => {
  const bus = eventBus(() => 1);
  const delivered: string[] = [];
  const hold = bus.holdNext();
  const stop = new AbortController();
  const proceed = Deferred.makeUnsafe<true>();

  const consumer = Effect.runPromiseExit(
    Stream.runForEach(bus.subscribe(), (event) =>
      Effect.sync(() => {
        delivered.push(event.type);
      }).pipe(Effect.andThen(Deferred.await(proceed)))
    ),
    { signal: stop.signal }
  );

  const emit = bus.emit({ data: {}, type: "explicit-release" });

  try {
    await hold.entered;
    assert.deepEqual(delivered, [], "not delivered while held");
    assert.equal(await pending(emit), true, "not acknowledged while held");

    hold.release();
    await Effect.runPromise(Effect.yieldNow);
    assert.deepEqual(
      delivered,
      ["explicit-release"],
      "delivered once explicitly released"
    );
    assert.equal(
      await pending(emit),
      true,
      "still unacknowledged until the consumer finishes and pulls again"
    );

    Deferred.doneUnsafe(proceed, Exit.succeed(true));
    await emit;
    assert.deepEqual(delivered, ["explicit-release"]);
  } finally {
    Deferred.doneUnsafe(proceed, Exit.succeed(true));
    hold.release();
    stop.abort();
    await consumer;
  }
});

test("held event bus: teardown cancellation never delivers or acknowledges a held event, even with a consumer poised to pull again", async () => {
  const teardown = Deferred.makeUnsafe<true>();
  const delivered: string[] = [];
  const followUpHandled = Deferred.makeUnsafe<true>();
  const nextPullReady = Deferred.makeUnsafe<true>();

  const bus = heldEventBus({
    now: () => 1,
    release: (held) =>
      Effect.raceFirst(
        held.pipe(Effect.as("released" as const)),
        Deferred.await(teardown).pipe(Effect.as("cancelled" as const))
      ),
    run: runPromise,
  });

  const stop = new AbortController();

  // Consumer poised to resubscribe and pull again immediately if its first stream ends.
  const consumer = Effect.runPromiseExit(
    Effect.gen(function* poisedConsumer() {
      yield* Stream.runForEach(bus.subscribe(), (event) =>
        Effect.sync(() => {
          delivered.push(event.type);
        })
      );

      yield* Stream.runForEach(bus.subscribe(), (event) =>
        Effect.sync(() => {
          delivered.push(event.type);

          if (event.type === "after-teardown") {
            Deferred.doneUnsafe(followUpHandled, Exit.succeed(true));
          }

          if (event.type === "third-pull") {
            Deferred.doneUnsafe(nextPullReady, Exit.succeed(true));
          }
        })
      );
    }),
    { signal: stop.signal }
  );

  const hold = bus.holdNext();
  const heldEmit = bus.emit({ data: {}, type: "cancelled-by-teardown" });

  try {
    await hold.entered;
    assert.deepEqual(delivered, [], "not delivered while held");
    assert.equal(await pending(heldEmit), true, "not acknowledged while held");

    // Queue follow-up events so the poised consumer immediately pulls again after teardown cancels the hold.
    bus.post({ data: {}, type: "after-teardown" });
    bus.post({ data: {}, type: "third-pull" });

    Deferred.doneUnsafe(teardown, Exit.succeed(true));

    await runPromise(Deferred.await(followUpHandled));
    await runPromise(Deferred.await(nextPullReady));

    assert.deepEqual(
      delivered,
      ["after-teardown", "third-pull"],
      "teardown cancellation never delivers the held event"
    );
    assert.equal(
      await pending(heldEmit),
      true,
      "teardown cancellation never acknowledges the held event, even after subsequent pulls"
    );
  } finally {
    hold.release();
    stop.abort();
    await consumer;
  }
});

test("scoped checkpoints, release/cancel gates, watchdog, and settleOnClock report diagnostics instead of hanging", async () => {
  // 1. Scoped gate release vs cancel teardown policies.
  await runPromise(
    Effect.gen(function* gatePolicies() {
      const sync = yield* checkpoints;
      const scopeA = yield* Scope.make();
      const scopeB = yield* Scope.make();

      const releasing = yield* sync
        .gate("releasing-gate", { onClose: "release" })
        .pipe(Scope.provide(scopeA));

      const cancelling = yield* sync
        .gate("cancelling-gate", { onClose: "cancel" })
        .pipe(Scope.provide(scopeB));

      const waitA = yield* Effect.forkChild(releasing.enter);
      const waitB = yield* Effect.forkChild(cancelling.enter);

      yield* releasing.entered;
      yield* cancelling.entered;
      assert.deepEqual(sync.snapshot().openGates, [
        "releasing-gate",
        "cancelling-gate",
      ]);

      yield* Scope.close(scopeA, Exit.void);
      yield* Scope.close(scopeB, Exit.void);

      assert.equal(yield* Fiber.join(waitA), "released");
      assert.equal(yield* Fiber.join(waitB), "cancelled");
      assert.deepEqual(sync.snapshot().openGates, []);
    })
  );

  // 2. Live-clock watchdog reports checkpoints seen, open gates, and state even under TestClock.
  await runPromise(
    Effect.gen(function* watchdogDiagnostics() {
      const sync = yield* checkpoints;
      const reached = yield* sync.checkpoint("step-one");
      const held = yield* sync.gate("blocked-io");

      yield* reached.reach(true);
      const worker = yield* Effect.forkChild(held.enter);
      yield* held.entered;

      const failure = yield* sync
        .watchdog("never-settles", Effect.never, {
          duration: "20 millis",
          state: () => "waiting=true",
        })
        .pipe(Effect.flip);

      assert.ok(Schema.is(Schema.instanceOf(HarnessWatchdogError))(failure));
      assert.equal(failure.label, "never-settles");
      assert.deepEqual(failure.checkpointsSeen, [
        "step-one",
        "blocked-io:entered",
      ]);
      assert.deepEqual(failure.openGates, ["blocked-io"]);
      assert.match(failure.message, /Harness watchdog \[never-settles\]/u);
      assert.match(
        failure.message,
        /checkpoints seen: step-one, blocked-io:entered/u
      );
      assert.match(failure.message, /open gates: blocked-io/u);
      assert.match(failure.message, /state: waiting=true/u);

      yield* held.release;
      yield* Fiber.join(worker);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );

  // 3. settleOnClock throws HarnessWatchdogError instead of silently falling back to an unsettled promise.
  const sync = await runPromise(checkpoints);
  sync.record("armed");
  let stepsMoved = 0;

  await assert.rejects(
    settleOnClock(
      never(),
      async () => {
        stepsMoved += 1;

        await Promise.resolve();
      },
      "1 second",
      2,
      {
        checkpoints: sync.diagnostics,
        label: "bounded-clock-test",
        state: () => `stepsMoved=${stepsMoved}`,
      }
    ),
    (error: Error) => {
      assert.ok(Schema.is(Schema.instanceOf(HarnessWatchdogError))(error));
      assert.equal(stepsMoved, 2);
      assert.match(error.message, /Harness watchdog \[bounded-clock-test\]/u);
      assert.match(error.message, /checkpoints seen: armed/u);
      assert.match(error.message, /stepsMoved=2/u);

      return true;
    }
  );
});

test("the harness filters raw events and resets each dropped subscription", async () => {
  const signal = testSignal();
  const bus = eventBus(() => 1);

  const read = async () =>
    await Effect.runPromiseExit(
      Stream.runHead(bus.subscribe({ types: ["session.created"] })),
      { signal }
    );

  const raw = {
    created: Number.NaN,
    data: { signed: -0 },
    type: "session.created",
  };

  const next = { ...raw, data: { next: true } };
  const skipped = bus.emit({ ...raw, type: "arbitrary" });
  bus.post(raw);
  const following = bus.emit(next);

  assert.deepEqual(await read(), Exit.succeed(Option.some(raw)));
  await skipped;
  assert.deepEqual(await read(), Exit.succeed(Option.some(next)));

  const dropAndReadGap = async (round: number) => {
    let completed = false;

    const empty = read().then((exit) => {
      completed = true;

      return exit;
    });

    await following;
    await Effect.runPromise(Effect.yieldNow);
    assert.equal(completed, false, `round ${round}: no stale drop`);

    bus.drop();
    const exit = await empty;
    assert.ok(Exit.isFailure(exit));
    assert.equal(
      Option.getOrUndefined(Cause.findErrorOption(exit.cause))?._tag,
      "SubscriptionDropped"
    );

    const gap = { ...raw, data: { round } };
    bus.post(gap);
    assert.deepEqual(await read(), Exit.succeed(Option.some(gap)));
  };

  await dropAndReadGap(1);
  await dropAndReadGap(2);
});

/** An activation over the fake host that only captures the host and records every event it is sent. */
const bare = async (dir = repo(), ids?: string) => {
  let captured: HostContext | undefined;
  const events: { data: unknown; type: string }[] = [];

  const h = await harness(
    dir,
    ids,
    undefined,
    undefined,
    undefined,
    undefined,
    (host) =>
      Effect.gen(function* capture() {
        captured = host;

        yield* Stream.runForEach(
          Stream.mapError(host.event.subscribe(), testFailure),
          ({ data, type }) =>
            Effect.sync(() => {
              events.push({ data, type });
            })
        ).pipe(Effect.forkScoped);
      })
  );

  return { ctx: present(captured), events, h };
};

const threeTurns = Effect.yieldNow.pipe(
  Effect.repeat({ times: 2 }),
  Effect.as(true)
);

/** Whether `promise` is still pending after the event loop has turned a few times. */
const pending = async (promise: Promise<unknown>) => {
  const settling = async () => {
    await Promise.allSettled([promise]);

    return false;
  };

  return await Promise.race([settling(), Effect.runPromise(threeTurns)]);
};

/** Adapts a latch to the fake host's Promise-based hold callbacks. */
const until = (held: Latch.Latch) => async () => {
  await Effect.runPromise(Latch.await(held));
};

/** A hold the test never lets go of. */
const never = async () => await Effect.runPromise(Effect.never);

/** The tag of the error an exit failed with. */
const failedWith = (exit: Exit.Exit<unknown, unknown>) => {
  const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

  return Predicate.hasProperty(error, "_tag") ? error._tag : undefined;
};

test("the host holds a session read, an instruction read, a storage read and a storage write until the test lets go", async () => {
  const { ctx, h } = await bare();
  const lead = h.S("lead");

  const storageRead = Latch.makeUnsafe();
  h.beforeStorageGet(until(storageRead));
  const read = runPromise(ctx.storage.get("k"));
  assert.equal(await pending(read), true, "the storage read waits");
  Latch.openUnsafe(storageRead);
  assert.equal(await read, undefined);
  h.beforeStorageGet();

  const storageWrite = Latch.makeUnsafe();
  const seen: [string, unknown][] = [];

  h.beforeSet(async (key, value) => {
    seen.push([key, value]);
    await Effect.runPromise(Latch.await(storageWrite));
  });

  const write = runPromise(ctx.storage.set("k", { v: 1 }));
  assert.equal(await pending(write), true, "the storage write waits");
  assert.equal(
    testWorld().storage.has("k"),
    false,
    "nothing is written while it waits"
  );
  Latch.openUnsafe(storageWrite);
  await write;
  assert.deepEqual(seen, [["k", { v: 1 }]]);
  assert.deepEqual(testWorld().storage.get("k"), { v: 1 });
  h.beforeSet();

  const sessionRead = Latch.makeUnsafe();
  h.beforeGet(until(sessionRead));

  const got = runPromise(
    hostResult(ctx.session.get.bind(ctx.session), { sessionID: lead })
  );

  assert.equal(await pending(got), true, "the session read waits");
  Latch.openUnsafe(sessionRead);
  const record = await got;
  assert.equal(record.id, lead);
  h.beforeGet();

  const entryRead = Latch.makeUnsafe();
  h.beforeEntries(until(entryRead));

  const listed = runPromise(
    hostResult(
      ctx.session.instructions.entry.list.bind(ctx.session.instructions.entry),
      { sessionID: lead }
    )
  );

  assert.equal(await pending(listed), true, "the instruction read waits");
  Latch.openUnsafe(entryRead);
  assert.deepEqual(await listed, []);
  h.beforeEntries();

  // With no hook, nothing waits.
  await runPromise(ctx.storage.set("k", { v: 2 }));
  assert.deepEqual(await runPromise(ctx.storage.get("k")), { v: 2 });
});

/** What the next test left held, for the one after it to see released. */
const leftHeld: Promise<unknown>[] = [];

/** The event it left held: the plugin's subscription closed before its next pull, so it was never acknowledged. */
const leftUnacknowledged: Promise<unknown>[] = [];

/** Events delivered to the bare consumer that left a held event behind. */
let leftDelivered: { data: unknown; type: string }[] = [];

test("a test leaves holds it never let go of: reads, a write, an admission and an event", async () => {
  const { ctx, events, h } = await bare();
  const lead = h.S("lead");
  leftDelivered = events;

  h.beforeStorageGet(never);
  h.beforeSet(never);
  h.beforeGet(never);
  h.beforeEntries(never);
  h.duringAdmission(never);
  const event = h.bus.holdNext();

  leftHeld.push(
    runPromise(ctx.storage.get("held")),
    runPromise(ctx.storage.set("held", 1)),
    runPromise(
      hostResult(ctx.session.get.bind(ctx.session), { sessionID: lead })
    ),
    runPromise(
      hostResult(
        ctx.session.instructions.entry.list.bind(
          ctx.session.instructions.entry
        ),
        { sessionID: lead }
      )
    ),
    runPromise(
      hostResult(ctx.session.prompt.bind(ctx.session), {
        sessionID: lead,
        text: "held",
      })
    )
  );

  leftUnacknowledged.push(
    h.bus.emit({ data: { sessionID: lead }, type: "held" })
  );

  await event.entered;

  assert.deepEqual(
    await Promise.all([...leftHeld, ...leftUnacknowledged].map(pending)),
    [true, true, true, true, true, true]
  );
});

test("…and the harness released every one of them at that test's end, closing the activation the event was held in", async () => {
  assert.equal(leftHeld.length, 5);
  await Promise.all(leftHeld);
  assert.deepEqual(
    leftDelivered,
    [],
    "teardown never delivered the held event"
  );
  assert.equal(
    await pending(present(leftUnacknowledged[0])),
    true,
    "teardown never acknowledged the held event"
  );
});

test("host storage keeps copies, records each read, pages a prefix in sorted order, and removes", async () => {
  const { ctx } = await bare();
  const value = { nested: { n: 1 } };

  await runPromise(ctx.storage.set("p:b", value));
  value.nested.n = 2;
  assert.deepEqual(
    testWorld().storage.get("p:b"),
    { nested: { n: 1 } },
    "written a copy"
  );

  const read = await runPromise(ctx.storage.get("p:b"));
  assert.deepEqual(read, { nested: { n: 1 } });
  assert.notEqual(read, testWorld().storage.get("p:b"), "read a copy");

  await runPromise(ctx.storage.set("p:a", 1));
  await runPromise(ctx.storage.set("q:a", 2));
  await runPromise(ctx.storage.get("missing"));
  assert.deepEqual(testWorld().storageReads, ["p:b", "missing"]);

  assert.deepEqual(
    await runPromise(ctx.storage.scan({ limit: 1, prefix: "p:" })),
    {
      entries: [{ key: "p:a", value: 1 }],
      next: "p:a",
    },
    "the first match in key order, with a cursor for the next page"
  );

  assert.deepEqual(
    await runPromise(
      ctx.storage.scan({ after: "p:a", limit: 1, prefix: "p:" })
    ),
    { entries: [{ key: "p:b", value: { nested: { n: 1 } } }], next: undefined },
    "the remaining match on the next page"
  );

  await runPromise(ctx.storage.remove("p:b"));
  assert.deepEqual([...testWorld().storage.keys()], ["p:a", "q:a"]);
});

test("the session double: what the host records of a session, a move, a deletion the activation alone remembers", async () => {
  const dir = repo();
  const { ctx, events, h } = await bare(dir, "harness-sessions");

  const get = async (name: string) =>
    await runPromiseExit(
      hostResult(ctx.session.get.bind(ctx.session), { sessionID: h.S(name) })
    );

  assert.deepEqual(
    await get("unknown"),
    Exit.succeed({
      agent: undefined,
      id: h.S("unknown"),
      location: { directory: dir },
      parentID: undefined,
      time: {},
    }),
    "an unknown session reads as a bare record"
  );

  await h.createSession("child", "directorate_reviewer", "lead", "a title");
  assert.equal(
    testWorld().sessionAgents.get(h.S("child")),
    "directorate_reviewer"
  );
  assert.equal(testWorld().parents.get(h.S("child")), h.S("lead"));

  assert.deepEqual(events.at(-1), {
    data: {
      agent: "directorate_reviewer",
      parentID: h.S("lead"),
      sessionID: h.S("child"),
      title: "a title",
    },
    type: "session.created",
  });

  testWorld().movedSessions.set(h.S("child"), "/elsewhere");

  testWorld().sessionRecords.set(h.S("child"), {
    outcome: "failed",
    time: { busy: undefined },
  });

  const child = await runPromise(
    hostResult(ctx.session.get.bind(ctx.session), { sessionID: h.S("child") })
  );

  assert.equal(child.agent, "directorate_reviewer");
  assert.deepEqual(child.location, { directory: "/elsewhere" });
  assert.equal(child.outcome, "failed");

  await h.deleteSession("child");
  assert.equal(events.at(-1)?.type, "session.deleted");
  assert.equal(failedWith(await get("child")), "Session.NotFoundError");

  // A deletion is the activation's own: the next one reads the session again.
  const next = await bare(dir, "harness-sessions");

  const again = await runPromise(
    hostResult(next.ctx.session.get.bind(next.ctx.session), {
      sessionID: h.S("child"),
    })
  );

  assert.equal(again.agent, "directorate_reviewer");
});

test("instruction entries: put, list and remove per session; the host refuses a failing session's writes", async () => {
  const { ctx, h } = await bare();
  const lead = h.S("lead");
  const { entry } = ctx.session.instructions;

  await runPromise(
    hostResult(entry.put.bind(entry), { key: "a", sessionID: lead, value: "1" })
  );
  await runPromise(
    hostResult(entry.put.bind(entry), { key: "b", sessionID: lead, value: "2" })
  );
  await runPromise(
    hostResult(entry.remove.bind(entry), { key: "a", sessionID: lead })
  );

  assert.deepEqual(
    await runPromise(hostResult(entry.list.bind(entry), { sessionID: lead })),
    [{ key: "b", value: "2" }]
  );

  assert.deepEqual([...present(testWorld().entries.get(lead))], [["b", "2"]]);

  testWorld().failingEntries.add(lead);

  try {
    const refused = await runPromiseExit(
      hostResult(entry.put.bind(entry), {
        key: "c",
        sessionID: lead,
        value: "3",
      })
    );

    assert.equal(failedWith(refused), "Denied");
  } finally {
    testWorld().failingEntries.delete(lead);
  }
});

test("admission: the first admission of an ID wins, the host queues and announces it before the caller returns", async () => {
  const { ctx, events, h } = await bare();
  const lead = h.S("lead");
  const id = SessionMessage.ID.make("msg_first");
  const order: string[] = [];

  h.duringAdmission(async (input) => {
    order.push(
      `admitting ${input.text}; queued ${testWorld().inbox.has(input.id)}`
    );

    await Promise.resolve();
  });

  const first = await runPromise(
    hostResult(ctx.session.prompt.bind(ctx.session), {
      id,
      sessionID: lead,
      text: "one",
    })
  );

  const second = await runPromise(
    hostResult(ctx.session.prompt.bind(ctx.session), {
      delivery: "steer",
      id,
      sessionID: lead,
      text: "two",
    })
  );

  assert.equal(second, first, "the held item answers the second admission");
  assert.equal(first.delivery, "queue");
  assert.deepEqual(first.payload.text, "one");

  assert.deepEqual(order, [
    "admitting one; queued true",
    "admitting two; queued true",
  ]);

  assert.equal(h.prompts.length, 2, "both calls are recorded");

  assert.deepEqual(
    testWorld().inbox.items.map((item) => item.id),
    [id]
  );

  // An emitted event is acknowledged once the consumer handled every event queued before it.
  await h.bus.emit({ data: {}, type: "barrier" });

  assert.deepEqual(
    events.filter(({ type }) => type === "session.inbox.enqueued").length,
    1,
    "one enqueued event"
  );

  const notice = SessionMessage.ID.make("msg_notice");

  await runPromise(
    hostResult(ctx.session.synthetic.bind(ctx.session), {
      id: notice,
      sessionID: lead,
      text: "told",
    })
  );

  await runPromise(
    hostResult(ctx.session.synthetic.bind(ctx.session), {
      id: notice,
      sessionID: lead,
      text: "again",
    })
  );

  assert.deepEqual(h.notices, ["told"], "a repeated notice is not told twice");
  assert.equal(present(testWorld().inbox.items.at(-1)).delivery, "steer");
  assert.equal(await runPromise(Deferred.await(h.notified)), "told");

  h.duringAdmission();
  h.rejectNextPrompt(new Error("refused once"));

  const refused = await runPromiseExit(
    hostResult(ctx.session.prompt.bind(ctx.session), {
      sessionID: lead,
      text: "three",
    })
  );

  assert.ok(Exit.isFailure(refused));
  await runPromise(
    hostResult(ctx.session.prompt.bind(ctx.session), {
      sessionID: lead,
      text: "four",
    })
  );

  assert.deepEqual(
    testWorld().inbox.items.map((item) => item.payload.text),
    ["one", "told", "four"],
    "a rejected prompt queues nothing, and only the next is rejected"
  );
});

test("history projection: a promoted input projects once, outcomes add idle markers, compaction leaves a checkpoint", async () => {
  const { ctx, events, h } = await bare();
  const lead = h.S("lead");

  const history = async () =>
    await runPromise(
      hostResult(ctx.session.context.bind(ctx.session), { sessionID: lead })
    );

  await h.projectOrdinary("hello");
  const item = present(testWorld().inbox.items.at(-1));
  await h.promote(item);
  await h.promote(item, false);
  const promoted = await history();

  assert.deepEqual(
    promoted.map((message) => message.id),
    [item.id],
    "an input projects once"
  );

  assert.deepEqual(
    events.map(({ type }) => type),
    [
      "session.inbox.enqueued",
      "session.inbox.delivered",
      "session.inbox.delivered",
    ]
  );

  h.projectOutcome("started");
  assert.equal(testWorld().executing.has(lead), true);

  const succeeded = h.projectOutcome("succeeded");
  const marker = present(testWorld().inbox.history.get(lead)?.at(-1));

  assert.equal(
    marker.type === "idle" && DateTime.toEpochMillis(marker.time.created),
    succeeded,
    "an outcome answers the time it was projected at"
  );

  const ended = () =>
    DateTime.toEpochMillis(
      present(testWorld().sessionRecords.get(lead)?.time.idle)
    );

  const first = ended();
  h.projectOutcome("failed");
  assert.equal(testWorld().executing.has(lead), false);
  assert.ok(ended() > first, "an end lands past the previous end");
  const settledHistory = await history();

  assert.deepEqual(
    settledHistory.map((message) => message.type),
    ["user", "idle", "idle"]
  );

  assert.equal(present(testWorld().inbox.history.get(lead)).length, 3);

  h.compactHistory(lead, "so far");
  const compacted = await history();

  assert.deepEqual(
    compacted.map((message) => message.type),
    ["compaction"]
  );
});

test("session.wait returns at once unless the session executes; then it blocks until interrupted", async () => {
  const { ctx, h } = await bare();
  const lead = Session.ID.make(h.S("lead"));

  await runPromise(
    hostResult(ctx.session.wait.bind(ctx.session), { sessionID: lead })
  );

  h.projectOutcome("started");
  const stop = new AbortController();

  const waiting = runPromiseExit(
    hostResult(ctx.session.wait.bind(ctx.session), { sessionID: lead }),
    {
      signal: stop.signal,
    }
  );

  assert.equal(await pending(waiting), true);
  assert.equal(blockedWaits(), 1);
  stop.abort();
  await waiting;
  assert.equal(blockedWaits(), 0);

  // A wait that completes the execution, as OpenCode's does once the session goes idle.
  h.completeOnWait("lead");
  await runPromise(
    hostResult(ctx.session.wait.bind(ctx.session), { sessionID: lead })
  );
  assert.equal(testWorld().executing.has(lead), false);
  assert.equal(
    present(testWorld().sessionRecords.get(lead)).outcome,
    "succeeded"
  );
});

/** The world the previous test left its host state in. */
const leftWorld: HostWorld[] = [];

test("a test leaves host state behind: storage, reads, entries, sessions, the inbox, history, records, executions", async () => {
  const { ctx, h } = await bare();
  const lead = h.S("lead");

  await runPromise(ctx.storage.set("left", 1));
  await runPromise(ctx.storage.get("left"));

  await runPromise(
    hostResult(
      ctx.session.instructions.entry.put.bind(ctx.session.instructions.entry),
      {
        key: "k",
        sessionID: lead,
        value: "v",
      }
    )
  );

  await h.createSession("child", "build", "lead");
  await h.move("/elsewhere");
  testWorld().failingEntries.add(lead);
  await h.projectOrdinary("left");
  h.projectOutcome("started");
  leftWorld.push(h.world);
});

test("…and the next test starts from a world of its own, with none of it", () => {
  const world = testWorld();

  assert.notEqual(world, leftWorld[0]);
  assert.equal(world.storage.size, 0);
  assert.equal(world.storageReads.length, 0);
  assert.equal(world.entries.size, 0);
  assert.equal(world.failingEntries.size, 0);
  assert.equal(world.sessionAgents.size, 0);
  assert.equal(world.parents.size, 0);
  assert.equal(world.movedSessions.size, 0);
  assert.equal(world.inbox.items.length, 0);
  assert.equal(world.inbox.history.size, 0);
  assert.equal(world.sessionRecords.size, 0);
  assert.equal(world.executing.size, 0);
});

test("an activation given a world of its own shares nothing with the test's", async () => {
  const own = hostWorld();
  const { h } = await bare();

  const isolated = await harness(
    repo(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    own
  );

  await isolated.createSession("lead", "build");
  assert.equal(isolated.world, own);
  assert.equal(own.sessionAgents.get(isolated.S("lead")), "build");
  assert.equal(h.world, testWorld());
  assert.equal(testWorld().sessionAgents.size, 0);
});

test("a reload keeps the host's state, with and without overlap; two Locations share the host store", async () => {
  const dir = repo();
  const { ctx, h } = await bare(dir, "harness-host-reload");
  const lead = h.S("lead");

  await runPromise(ctx.storage.set("kept", 1));

  await runPromise(
    hostResult(
      ctx.session.instructions.entry.put.bind(ctx.session.instructions.entry),
      {
        key: "k",
        sessionID: lead,
        value: "v",
      }
    )
  );

  await h.createSession("lead", "build");
  await h.projectOrdinary("kept");

  const check = (next: Harness, name: string) => {
    assert.equal(next.S("lead"), lead, `${name}: the same session ids`);
    assert.notEqual(next.scope, h.scope, `${name}: a new scope`);
    assert.deepEqual(testWorld().storage.get("kept"), 1, `${name}: storage`);
    assert.deepEqual([...present(testWorld().entries.get(lead))], [["k", "v"]]);
    assert.equal(testWorld().sessionAgents.get(lead), "build");
    assert.equal(testWorld().inbox.items.length, 1);
    assert.equal(present(testWorld().inbox.history.get(lead)).length, 1);
  };

  const reloaded = await reload(h);
  check(reloaded, "reload");
  const overlapped = await reload(reloaded, true);
  check(overlapped, "overlapping reload");
  assert.equal(reloaded.world, h.world, "a reload hands its world on");
  assert.equal(overlapped.world, h.world);

  const { first, second } = await twoLocations(repo(), repo());
  assert.equal(first.world, second.world, "two Locations share one world");
  assert.notEqual(first.S("lead"), second.S("lead"));
  assert.notEqual(first.built.dir, second.built.dir);
  assert.deepEqual(
    testWorld().storage.get("kept"),
    1,
    "both Locations see one store"
  );
});

const gitDir = () => realpathSync(mkdtempSync(path.join(state, "git-parity-")));

const gitPath = () => {
  const original = process.env["PATH"];

  if (process.platform !== "darwin" || Bun.which("git") !== "/usr/bin/git") {
    return original;
  }

  // Direct runs do not get the suite runner's resolved macOS Git binary.
  const { exitCode, stdout } = probeSync(["/usr/bin/xcrun", "--find", "git"]);
  const binary = stdout.trim();

  if (exitCode === 0 && path.isAbsolute(binary)) {
    return [path.dirname(binary), original].join(path.delimiter);
  }

  return original;
};

const parityGitPath = gitPath();

const gitEnv = (home: string) => ({
  GIT_ATTR_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_OPTIONAL_LOCKS: "0",
  HOME: home,
  LC_ALL: "C",
  PATH: parityGitPath,
  XDG_CONFIG_HOME: home,
});

const git = (dir: string, ...args: string[]) =>
  fixtureGit(dir, args, { env: gitEnv(state) }).trim();

const nativeGitSpawner = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer))
);

const initialGitRepo = (dir: string) => {
  initFixtureRepo(dir);
  writeFileSync(path.join(dir, "a.txt"), "version 1\n");
  writeFileSync(path.join(dir, ".gitignore"), "ignored.txt\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "first");
};

const cleanGitCopy = repoTemplate(gitDir, initialGitRepo);

const gitCommand = (
  dir: string,
  args: readonly string[],
  env: ChildProcess.CommandOptions["env"] = gitEnv(state)
) =>
  ChildProcess.make(
    "git",
    [
      "-c",
      "core.quotepath=off",
      "-c",
      "diff.suppressBlankEmpty=false",
      "-c",
      "diff.submodule=short",
      "-C",
      dir,
      ...args,
    ],
    { env, stdin: "ignore" }
  );

const readProcess = (command: ChildProcess.Command) =>
  Effect.gen(function* captureProcessOutput() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(command);

    return yield* Effect.all(
      {
        exitCode: child.exitCode,
        stderr: Stream.runCollect(child.stderr).pipe(Effect.map(Bytes.concat)),
        stdout: Stream.runCollect(child.stdout).pipe(Effect.map(Bytes.concat)),
      },
      { concurrency: 3 }
    );
  }).pipe(Effect.scoped);

type GitResult = Effect.Success<ReturnType<typeof readProcess>>;

const readNative = async (command: ChildProcess.Command) =>
  await runPromise(readProcess(command).pipe(Effect.provide(nativeGitSpawner)));

const assertGitParity = async (
  dir: string,
  args: readonly string[],
  command = gitCommand(dir, args),
  cached = cachedGitSpawnerLayer,
  reference?: GitResult | Promise<GitResult>
) => {
  const native = reference ?? readNative(command);

  // Worktree diffs can refresh the index even with optional locks disabled.
  // A no-index diff only reads its explicit operands.
  if (args[0] === "diff" && !args.includes("--no-index")) {
    await native;
  }

  const [expected, actual] = await Promise.all([
    native,
    runPromise(readProcess(command).pipe(Effect.provide(cached))),
  ]);

  assert.deepEqual(actual, expected, `${dir}: git ${args.join(" ")}`);

  return actual;
};

const cacheTest = (name: string, run: () => Promise<void>) => {
  test.serial(name, async () => {
    const nativeGit = process.env["DIRECTORATE_NATIVE_GIT"];
    delete process.env["DIRECTORATE_NATIVE_GIT"];

    try {
      await run();
    } finally {
      if (nativeGit !== undefined) {
        process.env["DIRECTORATE_NATIVE_GIT"] = nativeGit;
      }
    }
  });
};

cacheTest(
  "cached no-index diffs replay native bytes at new paths and invalidate on edits",
  async () => {
    const first = cleanGitCopy();
    const second = cleanGitCopy();
    const old = path.join(gitDir(), "a");
    const changed = path.join(gitDir(), "b");
    const nextOld = path.join(gitDir(), "longer-a");
    const nextChanged = path.join(gitDir(), "longer-b");
    const before = `old ${old}\n`;
    const after = `new ${changed}\n`;

    writeFileSync(old, before);
    writeFileSync(nextOld, before);
    writeFileSync(changed, after);
    writeFileSync(nextChanged, after);

    let spawns = 0;

    const counting = Layer.effect(
      ChildProcessSpawner.ChildProcessSpawner,
      Effect.gen(function* countNativeDiffs() {
        const native = yield* ChildProcessSpawner.ChildProcessSpawner;

        return ChildProcessSpawner.make((command) =>
          Effect.suspend(() => {
            spawns += 1;

            return native.spawn(command);
          })
        );
      })
    ).pipe(Layer.provide(nativeGitSpawner));

    const cached = trackedGitSpawnerLayer.pipe(Layer.provide(counting));
    const home = gitDir();
    const config = path.join(home, "git");
    mkdirSync(config);
    writeFileSync(path.join(config, "ignore"), "b\nlonger-b\n");

    const parity = async (
      dir: string,
      flags: readonly string[],
      a: string,
      b: string,
      expected?: GitResult
    ) => {
      const args = [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-index",
        ...flags,
        "--",
        a,
        b,
      ];

      const command = gitCommand(dir, args, {
        ...gitEnv(home),
        DIRECTORATE_DISPATCH_SHARD: dir === first ? "0/2" : "1/2",
      });

      return await assertGitParity(dir, args, command, cached, expected);
    };

    const formats = [
      [],
      ["--raw", "-z", "-p"],
      ["--name-status"],
      ["--name-only", "-z"],
    ];

    const relocate = [old, changed, nextOld, nextChanged].every((operand) =>
      /^\/[\w./-]+$/u.test(operand)
    );

    const expectedSpawns = formats.length * (relocate ? 2 : 4);

    await Promise.all(
      formats.flatMap((flags) => [
        parity(first, flags, "/dev/null", changed),
        parity(second, flags, "/dev/null", nextChanged),
        parity(first, flags, old, changed),
        parity(second, flags, nextOld, nextChanged),
      ])
    );
    assert.equal(
      spawns,
      expectedSpawns,
      "both pairs cache at their supported path granularity"
    );

    const { atime, mtime } = statSync(nextChanged);

    writeFileSync(nextChanged, after.replace("new ", "NEW "));
    utimesSync(nextChanged, atime, mtime);
    const edited = await parity(second, [], nextOld, nextChanged);
    assert.equal(
      spawns,
      expectedSpawns + 1,
      "an equal-length edit changes the cache key"
    );
    await parity(second, [], nextOld, nextChanged, edited);
    assert.equal(spawns, expectedSpawns + 1, "the edited result is cached too");

    const beforeStats = spawns;

    await parity(first, ["--stat"], old, changed);
    const stats = await parity(second, ["--stat"], nextOld, changed);
    await parity(second, ["--stat"], nextOld, changed, stats);
    assert.equal(
      spawns,
      beforeStats + 2,
      "width-sensitive stats cache exact operands"
    );

    const binary = path.join(path.dirname(nextChanged), "longer-b.bin");
    writeFileSync(binary, after);
    writeFileSync(path.join(config, "attributes"), "*.bin -diff\n");

    await parity(first, [], "/dev/null", changed);
    await parity(second, [], "/dev/null", binary);
    assert.equal(
      spawns,
      beforeStats + 4,
      "path-dependent attributes cache exact operands"
    );
  }
);

const statusRead = ["status", "--porcelain=v1", "-z"];

const filesRead = [
  "ls-files",
  "--cached",
  "--others",
  "--exclude-standard",
  "-v",
  "-s",
  "-z",
  "--",
];

const stagedRead = ["ls-files", "--stage", "-z", "--", "a.txt"];
const worktreeHash = ["hash-object", "--", "a.txt"];
const worktreeReads = [statusRead, filesRead, stagedRead, worktreeHash];

const headRead = ["rev-parse", "--verify", "-q", "HEAD"];
const branchRead = ["rev-parse", "--abbrev-ref", "HEAD"];
const worktreesRead = ["worktree", "list", "--porcelain", "-z"];
const mergeBaseRead = ["merge-base", "main", "HEAD"];

const refReads = [
  headRead,
  ["rev-parse", "--verify", "-q", "--end-of-options", "main^{commit}"],
  branchRead,
  mergeBaseRead,
  worktreesRead,
];

const commitReads = [
  [
    "log",
    "--no-color",
    "--no-ext-diff",
    "--date=short",
    "--format=%h %ad %an %s",
    "-n1",
    "HEAD",
    "--",
    "a.txt",
  ],
  [
    "show",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--stat",
    "--format=fuller",
    "--patch",
    "HEAD",
    "--",
    "a.txt",
  ],
  ["blame", "--date=short", "-L1,1", "HEAD", "--", "a.txt"],
  ["ls-tree", "-z", "HEAD", "--", "a.txt"],
  ["cat-file", "blob", "HEAD:a.txt"],
  ["cat-file", "-t", "HEAD:a.txt"],
  ["cat-file", "-e", "HEAD^{commit}"],
];

const readGitCommands = [
  ["rev-parse", "--show-toplevel"],
  ["rev-parse", "--git-common-dir"],
  ["rev-parse", "--git-dir"],
  ["rev-parse", "--is-inside-work-tree"],
  ["rev-parse", "--is-shallow-repository"],
  ...worktreeReads,
  ...refReads,
  ...commitReads,
];

const diffNames = ["diff", "--name-status", "-z", "--no-renames", "HEAD", "--"];

const refreshingGitCommands = [
  diffNames,
  ["diff", "--find-renames", "--numstat", "-U3", "HEAD", "--", "a.txt"],
  [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "-M",
    "--unified=3",
    "--raw",
    "-z",
    "-p",
    "HEAD",
    "--",
  ],
];

// These reads have identical output on a pristine copy and its clean linked
// worktree at the same commit. Path- and branch-dependent reads use their own
// native Git invocation in each checkout.
const sharedCleanReads = new Set<readonly string[]>([
  ...worktreeReads,
  ...commitReads,
  ...refreshingGitCommands,
  headRead,
]);

const cleanReferences = new Map<readonly string[], Promise<GitResult>>();

const cleanReference = (
  dir: string,
  args: readonly string[]
):
  | Promise<{
      exitCode: ChildProcessSpawner.ExitCode;
      stderr: Uint8Array<ArrayBuffer>;
      stdout: Uint8Array<ArrayBuffer>;
    }>
  | undefined => {
  if (!sharedCleanReads.has(args)) {
    return undefined;
  }

  const previous = cleanReferences.get(args);

  if (previous !== undefined) {
    return previous;
  }

  const reference = readNative(gitCommand(dir, args));
  cleanReferences.set(args, reference);

  return reference;
};

const assertGitReads = async (
  dir: string,
  reads = readGitCommands,
  diffs = refreshingGitCommands,
  clean = false
) => {
  const compare = async (args: readonly string[]) => {
    const result = await assertGitParity(
      dir,
      args,
      undefined,
      cachedGitSpawnerLayer,
      clean ? cleanReference(dir, args) : undefined
    );

    assert.equal(result.exitCode, 0, args.join(" "));
  };

  await Promise.all(reads.map(compare));
  await runEach(diffs, compare);
};

test.concurrent("cached Git matches native Git on a clean copy, including path-dependent output", async () => {
  const first = cleanGitCopy();

  await assertGitReads(first, readGitCommands, refreshingGitCommands, true);

  const ignore = ["check-ignore", "-q", "--", "ignored.txt"];

  const ignored = await assertGitParity(
    first,
    ignore,
    gitCommand(first, ignore, {
      ...gitEnv(state),
      GIT_LITERAL_PATHSPECS: "0",
    })
  );

  assert.equal(ignored.exitCode, 0);

  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const empty = path.join(first, "empty");
    const args = ["check-ignore", "-v", "--", "empty/ignored.txt"];

    mkdirSync(empty);
    await assertGitParity(first, args);
    chmodSync(empty, 0o644);

    try {
      await assertGitParity(first, args);
    } finally {
      chmodSync(empty, 0o755);
    }
  }
});

cacheTest(
  "byte-identical copies share Git reads and replay their own paths until they diverge",
  async () => {
    const first = cleanGitCopy();
    const second = cleanGitCopy();
    const home = gitDir();
    const config = path.join(home, "git");
    mkdirSync(config);
    writeFileSync(path.join(config, "ignore"), "cache-marker\n");
    const marker = Bun.randomUUIDv7();

    const queries = [
      ["rev-parse", "--show-toplevel"],
      ["rev-parse", "--absolute-git-dir"],
      ["rev-parse", "--verify", "HEAD"],
      ["status", "--porcelain=v1", "-z"],
      ["symbolic-ref", "-q", "--short", "HEAD"],
      ["hash-object", "--", "a.txt"],
    ];

    for (const dir of [first, second]) {
      writeFileSync(path.join(dir, "cache-marker"), marker);
    }

    let spawns = 0;

    const counting = Layer.effect(
      ChildProcessSpawner.ChildProcessSpawner,
      Effect.gen(function* countNativeReads() {
        const native = yield* ChildProcessSpawner.ChildProcessSpawner;

        return ChildProcessSpawner.make((command) =>
          Effect.suspend(() => {
            spawns += 1;

            return native.spawn(command);
          })
        );
      })
    ).pipe(Layer.provide(nativeGitSpawner));

    const cached = trackedGitSpawnerLayer.pipe(Layer.provide(counting));

    const check = async (
      dir: string,
      shard = "0/2",
      expected: readonly (GitResult | undefined)[] = []
    ) =>
      await Promise.all(
        queries.map(async (args, index) => {
          const actual = await assertGitParity(
            dir,
            args,
            gitCommand(dir, args, {
              ...gitEnv(home),
              DIRECTORATE_DISPATCH_SHARD: shard,
            }),
            cached,
            expected[index]
          );

          assert.equal(actual.exitCode, 0);

          return actual;
        })
      );

    assert.notEqual(first, second);
    const original = await check(first);
    assert.equal(spawns, queries.length);

    // Only the first two results contain paths to the copy.
    const other = await check(second, "1/2", [
      undefined,
      undefined,
      ...original.slice(2),
    ]);

    assert.equal(
      spawns,
      queries.length,
      "the second copy uses the first copy's cached results"
    );
    assert.notDeepEqual(other[0], original[0]);
    assert.notDeepEqual(other[1], original[1]);
    assert.deepEqual(other.slice(2), original.slice(2));

    writeFileSync(path.join(second, "a.txt"), "version 2\n");

    // Only status and the worktree hash can change after this edit.
    const changed = await check(second, "1/2", [
      ...other.slice(0, 3),
      undefined,
      other[4],
    ]);

    assert.notDeepEqual(changed[3], original[3]);
    assert.deepEqual(await check(first, "0/2", original), original);
    assert.equal(spawns, 2 * queries.length);

    writeFileSync(path.join(config, "ignore"), "");

    const unignored = await check(first, "0/2", [
      ...original.slice(0, 3),
      undefined,
      ...original.slice(4),
    ]);

    assert.notDeepEqual(unignored[3], original[3]);
    assert.equal(spawns, 3 * queries.length);
  }
);

test.concurrent("a same-size global attributes rewrite invalidates a warmed worktree hash", async () => {
  const dir = cleanGitCopy();
  const home = gitDir();
  const config = path.join(home, "git");
  mkdirSync(config);
  const attributes = path.join(config, "attributes");
  const time = new Date("2020-01-01T00:00:00Z");
  const args = ["hash-object", "--", "a.txt"];

  const command = gitCommand(dir, args, {
    ...gitEnv(home),
    GIT_ATTR_NOSYSTEM: undefined,
  });

  writeFileSync(path.join(dir, "a.txt"), "version 1\r\n");
  writeFileSync(attributes, "a.txt -text\n");
  utimesSync(attributes, time, time);
  const before = await assertGitParity(dir, args, command);
  assert.equal(before.exitCode, 0);

  writeFileSync(attributes, "a.txt text \n");
  utimesSync(attributes, time, time);
  assert.notDeepEqual(await assertGitParity(dir, args, command), before);
});

test.concurrent("Git object and symbolic-ref writes still use native Git", async () => {
  const dir = cleanGitCopy();
  writeFileSync(path.join(dir, "payload"), "new object\n");
  const args = ["hash-object", "--", "payload"];
  const hash = await assertGitParity(dir, args);
  const oid = Buffer.from(hash.stdout).toString().trim();

  const writes = [
    ["hash-object", "-w", "--", "payload"],
    ["symbolic-ref", "refs/heads/alias", "refs/heads/main"],
  ];

  await runEach(writes, async (write) => {
    const result = await runPromise(
      readProcess(gitCommand(dir, write)).pipe(
        Effect.provide(cachedGitSpawnerLayer)
      )
    );

    assert.equal(result.exitCode, 0, write.join(" "));
  });

  assert.equal(git(dir, "cat-file", "-p", oid), "new object");
  assert.equal(git(dir, "symbolic-ref", "refs/heads/alias"), "refs/heads/main");
});

test.concurrent("cached Git matches native Git through edits, untracked files, staging, commits, branch switches and detached HEAD", async () => {
  const dir = cleanGitCopy();
  await assertGitReads(dir, worktreeReads, refreshingGitCommands, true);

  writeFileSync(path.join(dir, "a.txt"), "version 2\n");
  await assertGitReads(dir, [statusRead, worktreeHash]);
  writeFileSync(path.join(dir, "untracked.txt"), "new\n");
  await assertGitReads(dir, [statusRead, filesRead], []);
  git(dir, "add", "a.txt");
  await assertGitReads(dir, [statusRead, filesRead, stagedRead], []);
  git(dir, "commit", "-qm", "second");
  await assertGitReads(
    dir,
    [...refReads, ...commitReads, statusRead],
    [diffNames]
  );
  git(dir, "switch", "-q", "-c", "older", "HEAD^");
  await assertGitReads(
    dir,
    [
      headRead,
      branchRead,
      mergeBaseRead,
      worktreesRead,
      statusRead,
      worktreeHash,
    ],
    []
  );
  git(dir, "switch", "-q", "--detach", "main");
  await assertGitReads(dir, [headRead, branchRead, worktreesRead], []);
});

test.concurrent("staging invalidates a warmed index query without a prior worktree change", async () => {
  const dir = cleanGitCopy();
  const args = ["ls-files", "--stage", "-z", "--", "a.txt"];
  const before = await assertGitParity(dir, args);

  git(dir, "update-index", "--chmod=+x", "a.txt");
  assert.notDeepEqual(await assertGitParity(dir, args), before);
});

test.concurrent("a same-size ref rewrite with its mtime restored invalidates a warmed HEAD query", async () => {
  const time = new Date("2020-01-01T00:00:00Z");
  const dir = cleanGitCopy();
  const ref = path.join(dir, ".git", "refs", "heads", "main");
  const previous = readFileSync(ref);

  git(dir, "commit", "--allow-empty", "-qm", "second");
  // Establish the exact mtime before warming the cache, including on filesystems
  // whose nanosecond timestamps cannot round-trip through Date.
  utimesSync(ref, time, time);
  const before = await assertGitParity(dir, headRead);

  writeFileSync(ref, previous);
  utimesSync(ref, time, time);
  assert.notDeepEqual(await assertGitParity(dir, headRead), before);
});

for (const storage of ["loose object", "packfile"]) {
  test.concurrent(`removing a ${storage} inside .git/objects invalidates a warmed blob query`, async () => {
    const dir = cleanGitCopy();

    if (storage === "packfile") {
      git(dir, "repack", "-adq");
    }

    const args = ["cat-file", "blob", "HEAD:a.txt"];
    const before = await assertGitParity(dir, args);
    assert.equal(before.exitCode, 0);

    const objects = path.join(dir, ".git", "objects");
    const pack = path.join(objects, "pack");

    if (storage === "packfile") {
      rmSync(
        path.join(
          pack,
          present(readdirSync(pack).find((name) => name.endsWith(".pack")))
        )
      );
    } else {
      const oid = git(dir, "rev-parse", "HEAD:a.txt");
      rmSync(path.join(objects, oid.slice(0, 2), oid.slice(2)));
    }

    const missing = await assertGitParity(dir, args);
    assert.notEqual(missing.exitCode, 0);
    assert.ok(missing.stderr.length > 0);
  });
}

test.concurrent("cached Git matches native Git for non-repos, failures, symlinks, worktrees and repo overrides", async () => {
  const dir = cleanGitCopy();
  const notRepo = gitDir();
  const root = ["rev-parse", "--show-toplevel"];
  const outside = await assertGitParity(notRepo, root);
  assert.notEqual(outside.exitCode, 0);

  mkdirSync(path.join(notRepo, ".git"));
  const malformed = await assertGitParity(notRepo, root);
  assert.notEqual(
    malformed.exitCode,
    0,
    "a directory named .git is not sufficient"
  );

  await assertGitParity(dir, root);

  const failures = [
    ["rev-parse", "--verify", "missing"],
    ["rev-parse", "--verify", "-q", "missing"],
    ["cat-file", "blob", "HEAD:missing"],
    ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"],
  ];

  await Promise.all(
    failures.map(async (args) => {
      const result = await assertGitParity(dir, args);
      assert.notEqual(result.exitCode, 0, args.join(" "));
    })
  );

  const alias = path.join(notRepo, "alias");
  symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
  await assertGitParity(alias, root);
  const other = cleanGitCopy();

  const gitDirOverride = ChildProcess.make(
    "git",
    [
      "--git-dir",
      path.join(other, ".git"),
      "--work-tree",
      other,
      "-C",
      dir,
      ...root,
    ],
    { env: gitEnv(state) }
  );

  await assertGitParity(dir, root, gitDirOverride);
  await assertGitParity(
    dir,
    root,
    gitCommand(dir, root, {
      ...gitEnv(state),
      GIT_DIR: path.join(other, ".git"),
      GIT_WORK_TREE: other,
    })
  );

  const output = path.join(notRepo, "output");
  const writingDiff = ["diff", `--output=${output}`, "HEAD"];

  const written = await readNative(gitCommand(dir, writingDiff));

  rmSync(output);
  await assertGitParity(
    dir,
    writingDiff,
    undefined,
    cachedGitSpawnerLayer,
    written
  );
  // Removing the file also asserts that the wrapped spawner created it.
  rmSync(output);
  writeFileSync(output, "different\n");

  const noIndex = ["diff", "--no-index", "--", path.join(dir, "a.txt"), output];

  await assertGitParity(dir, noIndex);
  writeFileSync(output, "another external edit\n");
  await assertGitParity(dir, noIndex);

  const linked = path.join(notRepo, "linked");
  const before = await assertGitParity(dir, worktreesRead);
  git(dir, "worktree", "add", "-qb", "linked", linked);
  assert.notDeepEqual(await assertGitParity(dir, worktreesRead), before);
  await assertGitReads(linked, readGitCommands, refreshingGitCommands, true);
});

for (const failure of ["interruption", "spawn failure"]) {
  cacheTest(
    `a cache fill's ${failure} does not poison concurrent readers or future hits`,
    async () => {
      await runPromise(
        Effect.gen(function* concurrentCacheReaders() {
          const native = yield* ChildProcessSpawner.ChildProcessSpawner;
          const fs = yield* FileSystem.FileSystem;
          const paths = yield* Path.Path;
          const entered = yield* Deferred.make<undefined>();
          const release = yield* Deferred.make<undefined>();

          const dir = cleanGitCopy();
          yield* fs.writeFileString(
            paths.join(dir, "cache-marker"),
            Bun.randomUUIDv7()
          );

          const command = gitCommand(dir, [
            "rev-parse",
            "--verify",
            "-q",
            "HEAD",
          ]);

          let spawns = 0;

          const controlled = ChildProcessSpawner.make((requested) =>
            Effect.gen(function* holdFirstSpawn() {
              spawns += 1;

              if (spawns === 1) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);

                return yield* native.spawn(
                  ChildProcess.make(paths.join(state, "missing-git"))
                );
              }

              return yield* native.spawn(requested);
            })
          );

          const layer = trackedGitSpawnerLayer.pipe(
            Layer.provide(
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, controlled)
            )
          );

          const read = readProcess(command);
          const cached = read.pipe(Effect.provide(layer));

          const first = yield* cached.pipe(
            Effect.forkChild({ startImmediately: true })
          );

          yield* Deferred.await(entered);

          const second = yield* cached.pipe(
            Effect.forkChild({ startImmediately: true })
          );

          assert.equal(
            spawns,
            1,
            "the second caller joined the in-flight fill"
          );

          yield* failure === "interruption"
            ? Fiber.interrupt(first)
            : Deferred.succeed(release, undefined);

          const failed = yield* Fiber.await(first);
          assert.ok(Exit.isFailure(failed));
          assert.equal(
            Cause.hasInterruptsOnly(failed.cause),
            failure === "interruption"
          );

          if (failure === "spawn failure") {
            assert.ok(Option.isSome(Cause.findErrorOption(failed.cause)));
          }

          const expected = yield* read;
          assert.equal(expected.exitCode, 0);
          assert.deepEqual(yield* Fiber.join(second), expected);
          assert.equal(spawns, 2);
          assert.deepEqual(yield* cached, expected);
          assert.deepEqual(yield* cached, expected);
          assert.equal(
            spawns,
            3,
            "a fresh fill succeeds and the next call hits"
          );
        }).pipe(Effect.provide(nativeGitSpawner))
      );
    }
  );
}
