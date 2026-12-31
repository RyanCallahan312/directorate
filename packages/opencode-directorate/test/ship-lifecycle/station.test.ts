import { afterEach, test } from "bun:test";
// New peers serve independent reviews. A legacy root lease still blocks admission.
import assert from "node:assert/strict";

import { Session } from "@opencode/schema/session";
import {
  Clock,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Schema,
  Scope,
} from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { reviewClaim } from "../../src/platform/claims.ts";
import { ProcessIdentity } from "../../src/platform/process-identity.ts";
import { stationRoot } from "../../src/records/lease.ts";
import { LEASE_FILE } from "../../src/records/lease/file.ts";
import { SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { readText, runScoped, scopedTest, writeText } from "../effect-test.ts";
import type { TestPlatformServices } from "../effect-test.ts";
import {
  harness,
  permissionEvent,
  present,
  repo,
  sealOf,
  settled,
  state,
} from "../harness.ts";
import type { Harness } from "../harness.ts";
import { hostResult } from "../host-failure.ts";
import { expectWarnings, runPromise } from "../logs.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";

const removeHeartbeat = Effect.gen(function* removeHeartbeat() {
  const paths = yield* Path.Path;
  const root = stationRoot(paths, state, yield* ProcessIdentity);
  yield* (yield* FileSystem.FileSystem).remove(paths.join(root, LEASE_FILE));
});

/** A live server process on this host other than this one: the test runner that started it. */
const holder = process.ppid;

/** Places another live server's lease in the configured root, freshly heartbeaten. */
const plantForeign = Effect.gen(function* plantForeign() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { host } = yield* ProcessIdentity;
  const at = yield* TestClock.withLive(Clock.currentTimeMillis);

  const file = path.join(state, LEASE_FILE);
  yield* fs.makeDirectory(state, { recursive: true });
  yield* fs.writeFileString(
    file,
    JSON.stringify({
      acquiredAt: at,
      host,
      pid: holder,
      token: `planted-${holder}`,
    })
  );
  yield* fs.utimes(file, new Date(at), new Date(at));
});

// A test's foreign server goes with the test.
const removeForeign = Effect.gen(function* removeForeign() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.remove(path.join(state, LEASE_FILE), { force: true });
});

afterEach(async () => {
  await runScoped(removeForeign);
});

const elsewhere = new RegExp(
  `already running in OpenCode server process ${holder}\\b`,
  "u"
);

/** Runs `body` on a test clock, with a runner for the plugin and a way to move the clock on. */
const onTestClock = async (
  body: (clock: {
    readonly adjust: (duration: Duration.Input) => Promise<void>;
    readonly load: (dir: string) => Promise<Harness>;
    readonly run: <A, E>(
      effect: Effect.Effect<A, E, TestPlatformServices>
    ) => Promise<A>;
  }) => Promise<void>
) => {
  await runScoped(
    Effect.gen(function* testClock() {
      yield* TestClock.setTime(
        yield* TestClock.withLive(Clock.currentTimeMillis)
      );
      const context = yield* Effect.context<TestPlatformServices>();

      const run = async <A, E>(
        effect: Effect.Effect<A, E, TestPlatformServices>
      ) => await Effect.runPromiseWith(context)(effect);

      const adjust = async (duration: Duration.Input) => {
        await run(TestClock.adjust(duration));
      };

      yield* Effect.promise(async () => {
        await body({
          adjust,
          load: async (dir) => {
            const loaded = await harness(dir, undefined, run);
            await settled(adjust);

            return loaded;
          },
          run,
        });
      });
    }).pipe(Effect.provide(TestClock.layer()))
  );
};

/** Yields to real I/O with a live timeout; Station timers still run on the test's clock. */
const eventually = async (done: () => boolean | Promise<boolean>) => {
  const finished = await runPromise(
    Effect.gen(function* waitForStation() {
      const check = Effect.promise(async () => await done());

      while (!(yield* check)) {
        yield* Effect.yieldNow;
      }
    }).pipe(Effect.timeoutOption("5 seconds"))
  );

  assert.ok(Option.isSome(finished), "it never happened");
};

/** What the permission hook decides for `agent` dispatching `target`. */
const decide = async (h: Harness, agent: string, target: string) => {
  const event = permissionEvent(agent, "subagent", target);
  await present(h.hooks["permission.evaluate"])(event);

  return event.effect;
};

test("a legacy server's lease puts a new activation on standby: hooks are inert, a tool and a command name the holder, and it takes over within 15 seconds once the holder goes", async () => {
  await onTestClock(async ({ adjust, load, run }) => {
    await run(plantForeign);

    const h = await load(repo());

    await assert.rejects(
      h.call("directorate_seal", {
        mode: "standard",
        target: { kind: "local" },
      }),
      elsewhere
    );
    const review = present(h.commands.get("directorate-review"));
    await assert.rejects(
      run(
        hostResult(review.execute.bind(review), {
          delivery: "queue",
          prompt: { text: "" },
          sessionID: Session.ID.make(h.S("lead")),
        })
      ),
      elsewhere
    );
    assert.equal(
      await decide(h, "build", "directorate_auditor"),
      "allow",
      "the access hook is inert on standby"
    );

    // Still held: the next check stays on standby.
    await adjust("15 seconds");
    await settled(adjust);
    await assert.rejects(h.call("directorate_ledger_list", {}), elsewhere);

    await run(removeForeign);
    await adjust("15 seconds");
    await settled(adjust);

    const sealed = await h.call("directorate_seal", {
      mode: "standard",
      target: { kind: "local" },
    });

    assert.ok(sealOf(sealed.content));
    assert.equal(
      await decide(h, "build", "directorate_auditor"),
      "deny",
      "the access hook runs once this server holds the lease"
    );
  });
});

test("a server that loses its lease stops every writer at once and stands by, naming the new holder", async () => {
  await onTestClock(async ({ adjust, load, run }) => {
    expectWarnings(/this server lost its lease/u);

    const h = await load(repo());

    const sealed = await h.call("directorate_seal", {
      mode: "standard",
      target: { kind: "local" },
    });

    const seal = SealIdSchema.make(sealOf(sealed.content));

    const holderOf = async () =>
      await run(
        useProcessClaims((claims) => claims.holderOf(reviewClaim(seal))).pipe(
          Effect.provide(writerCapabilities)
        )
      );

    await h.call("directorate_diff", { seal });
    assert.ok(await holderOf(), "the review's writer runs here");

    // A legacy server appeared while this server lost its own heartbeat.
    await run(plantForeign);
    await run(removeHeartbeat);
    await adjust("15 seconds");
    await eventually(async () => (await holderOf()) === undefined);
    await settled(adjust);

    assert.equal(await holderOf(), undefined, "the review's writer stopped");
    await assert.rejects(h.call("directorate_ledger_list", {}), elsewhere);
  });
});

test("a server whose lease vanished stops every writer and stands by until its next check, then takes the lease again", async () => {
  await onTestClock(async ({ adjust, load, run }) => {
    expectWarnings(/this server lost its lease/u);

    const h = await load(repo());

    const sealed = await h.call("directorate_seal", {
      mode: "standard",
      target: { kind: "local" },
    });

    const seal = SealIdSchema.make(sealOf(sealed.content));

    const holderOf = async () =>
      await run(
        useProcessClaims((claims) => claims.holderOf(reviewClaim(seal))).pipe(
          Effect.provide(writerCapabilities)
        )
      );

    await h.call("directorate_diff", { seal });
    assert.ok(await holderOf());

    // Someone removed this server’s heartbeat.
    await run(removeHeartbeat);
    await adjust("15 seconds");
    await eventually(async () => (await holderOf()) === undefined);
    await settled(adjust);

    // Fail-stop: on standby, not straight back to leasing.
    await assert.rejects(
      h.call("directorate_ledger_list", {}),
      /lost its lease\); this server stays on standby/u
    );

    await adjust("15 seconds");
    await settled(adjust);
    await h.call("directorate_ledger_list", {});
    await h.call("directorate_diff", { seal });
    assert.ok(await holderOf(), "the writer runs here again");
  });
});

const decodeSeal = Schema.decodeUnknownSync(SealJson);

/** A seal's children as stored now: each run's call and status. */
const childrenOf = Effect.fnUntraced(function* childrenOf(seal: string) {
  const path = yield* Path.Path;

  const record = yield* readText(path.join(state, seal, "seal.json")).pipe(
    Effect.map(decodeSeal)
  );

  return record.children.map(({ call, status }) => ({ call, status }));
});

test("a dropped subscription resumes live delivery after 5 seconds without settling from the gap", async () => {
  await onTestClock(async ({ adjust, load, run }) => {
    expectWarnings(/the host's event stream failed/u);

    const h = await load(repo());

    const sealed = await h.call("directorate_seal", {
      mode: "standard",
      target: { kind: "local" },
    });

    const seal = sealOf(sealed.content);

    await h.launch(
      "c1",
      "directorate_auditor",
      "lens: correctness\nseal: x\nquestion: q1",
      "a",
      "running"
    );
    h.projectOutcome("started", "a");

    h.bus.drop();
    await settled(adjust);

    // The Auditor finishes while nothing listens: the host records it; no event reaches the plugin.
    h.projectOutcome("succeeded", "a");
    assert.deepEqual(await run(childrenOf(seal)), [
      { call: "c1", status: "running" },
    ]);

    // Resubscribing does not turn a host record into live settlement evidence.
    await adjust("5 seconds");
    await settled(adjust);
    assert.deepEqual(await run(childrenOf(seal)), [
      { call: "c1", status: "running" },
    ]);
    await h.execution("succeeded", "a");
    // The bus acknowledges a pull; the Station's queued handler writes the record afterward.
    await eventually(async () => {
      const children = await run(childrenOf(seal));

      return children[0]?.status === "completed";
    });
    assert.deepEqual(await run(childrenOf(seal)), [
      { call: "c1", status: "completed" },
    ]);
  });
});

/** Who holds `seal`'s review writer now, if anyone. */
const reviewHolder = async (seal: string) =>
  await runPromise(
    useProcessClaims((claims) =>
      claims.holderOf(reviewClaim(SealIdSchema.make(seal)))
    ).pipe(Effect.provide(writerCapabilities))
  );

/** Seals a review on `h` and brings its writer up there. */
const openReview = async (h: Harness) => {
  const sealed = await h.call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);
  await h.call("directorate_diff", { seal });

  return seal;
};

test("two OpenCode servers can seal independent reviews in one state root", async () => {
  const dir = repo();
  const first = await harness(dir, "server-a");

  const peer = await runScoped(
    ProcessIdentity.use((identity) =>
      Effect.succeed(ProcessIdentity.of({ ...identity, pid: holder }))
    )
  );

  const runPeer: typeof runPromise = async (effect, options) =>
    await runPromise(
      effect.pipe(Effect.provideService(ProcessIdentity, peer)),
      options
    );

  const other = await harness(dir, "server-b", runPeer);
  const [a, b] = await Promise.all([openReview(first), openReview(other)]);
  assert.notEqual(a, b);

  await runScoped(
    Effect.gen(function* independentHeartbeats() {
      const paths = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;

      for (const identity of [yield* ProcessIdentity, peer]) {
        const root = stationRoot(paths, state, identity);
        assert.ok(yield* fs.exists(paths.join(root, LEASE_FILE)));
      }

      assert.equal(
        yield* fs.exists(paths.join(state, LEASE_FILE)),
        false,
        "neither server keeps a global lease after boot"
      );
    })
  );
  assert.ok(await reviewHolder(a));
  assert.ok(await reviewHolder(b));
});

const overlap = async (h: Harness) => {
  const { commandsLayer, deny, dir, existing, ids, run } = h.built;

  return await harness(
    dir,
    ids,
    run,
    deny,
    existing,
    commandsLayer,
    undefined,
    h.world
  );
};

test(
  "repeating an explicit diff read or coverage disposition does not rewrite the seal",
  scopedTest(function* countsSealWrites() {
    const dir = repo();
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;

    yield* writeText(
      paths.join(dir, "src/wide.ts"),
      `${Array.from(
        { length: 300 },
        (_, i) => `export const v${i} = "${"x".repeat(400)}"`
      ).join("\n")}\n`
    );

    let writes = 0;

    const witnessed: FileSystem.FileSystem = {
      ...fs,
      rename: (from, to) =>
        fs.rename(from, to).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (
                paths.basename(to) === "seal.json" &&
                paths.dirname(paths.dirname(to)) === state
              ) {
                writes += 1;
              }
            })
          )
        ),
    };

    const run: typeof runPromise = async (effect, options) =>
      await runPromise(
        effect.pipe(Effect.provideService(FileSystem.FileSystem, witnessed)),
        options
      );

    const h = yield* Effect.promise(
      async () => await harness(dir, undefined, run)
    );

    const opened = yield* Effect.promise(
      async () =>
        await h.call("directorate_seal", {
          mode: "standard",
          target: { kind: "local" },
        })
    );

    const seal = sealOf(opened.content);
    writes = 0;

    const diff = { regions: ["R1"], seal };
    yield* Effect.promise(async () => await h.call("directorate_diff", diff));
    assert.equal(writes, 1, "the first reader writes a receipt");
    yield* Effect.promise(async () => await h.call("directorate_diff", diff));
    assert.equal(writes, 1, "an identical reader receipt writes nothing");
    yield* Effect.promise(
      async () =>
        await h.call(
          "directorate_diff",
          diff,
          "directorate_auditor",
          "another-reader"
        )
    );
    assert.equal(writes, 2, "a different reader writes its own receipt");

    const coverage = {
      disposition: "skipped",
      note: "Out of scope",
      regions: ["R2"],
      seal,
    };

    yield* Effect.promise(
      async () => await h.call("directorate_coverage", coverage)
    );
    assert.equal(writes, 3, "the first disposition writes");
    yield* Effect.promise(
      async () => await h.call("directorate_coverage", coverage)
    );
    assert.equal(
      writes,
      3,
      "an identical coverage disposition and note writes nothing"
    );
    yield* Effect.promise(
      async () =>
        await h.call("directorate_coverage", {
          ...coverage,
          note: "Deferred to another review",
        })
    );
    assert.equal(writes, 4, "a changed note writes");

    const record = yield* readText(paths.join(state, seal, "seal.json")).pipe(
      Effect.map(decodeSeal)
    );

    const wide = present(
      record.regions.find((r) => r.file === "src/wide.ts")
    ).id;

    const page = { regions: [wide], seal };

    const first = yield* Effect.promise(
      async () => await h.call("directorate_diff", page)
    );

    assert.match(first.content, /continues: /u);
    assert.equal(writes, 5, "the first partial page writes its offset");

    const second = yield* Effect.promise(
      async () => await h.call("directorate_diff", page)
    );

    assert.match(second.content, /continued from body line/u);
    assert.equal(writes, 6, "a changed offset writes");
  })
);

test("the host's location.shutdown drains the activation: its writers stop and release their claims, and it takes no new command", async () => {
  const h = await harness(repo());
  const seal = await openReview(h);
  assert.ok(await reviewHolder(seal));

  h.bus.post({ data: {}, type: "location.shutdown" });
  await eventually(async () => (await reviewHolder(seal)) === undefined);

  await assert.rejects(h.call("directorate_ledger_list", {}), /reloading/u);
});

test("the successor handles live Dispatch events after the previous writer closes", async () => {
  const h = await harness(repo(), "overlap-tap");
  const seal = await openReview(h);

  await h.launch(
    "c1",
    "directorate_auditor",
    "lens: correctness\nseal: x\nquestion: q1",
    "a",
    "running"
  );

  const previous = present(await reviewHolder(seal));
  const successor = await overlap(h);
  await settled();

  assert.deepEqual(await reviewHolder(seal), previous);
  await h.built.run(Scope.close(h.scope, Exit.void));
  await successor.call("directorate_diff", { seal });
  const currentHolder = present(await reviewHolder(seal));
  assert.notEqual(currentHolder.epoch, previous.epoch);

  const finished = {
    created: Date.now(),
    data: { sessionID: h.S("a") },
    id: "evt-overlap-finished",
    type: "session.execution.succeeded",
  };

  h.projectOutcome("succeeded", "a");
  await successor.bus.emit(finished);
  await settled();

  assert.deepEqual(await reviewHolder(seal), currentHolder);
  assert.deepEqual(await runScoped(childrenOf(seal)), [
    { call: "c1", status: "completed" },
  ]);
});

test("an overlapping activation refuses a contested review without disturbing its writer", async () => {
  const h = await harness(repo(), "overlap-review");
  const seal = await openReview(h);
  const before = present(await reviewHolder(seal));

  const successor = await overlap(h);
  await settled();

  await assert.rejects(
    successor.call("directorate_diff", { seal }),
    /already held by a Directorate writer/u
  );
  assert.deepEqual(await reviewHolder(seal), before);

  await h.call("directorate_diff", { seal });
  await h.built.run(Scope.close(h.scope, Exit.void));
  await successor.call("directorate_diff", { seal });
  assert.notEqual(present(await reviewHolder(seal)).epoch, before.epoch);
});
