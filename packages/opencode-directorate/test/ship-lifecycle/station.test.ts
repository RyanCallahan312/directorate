import { afterEach, test } from "bun:test";
// The Station: one OpenCode server per state root. A second server's activation succeeds on standby, with inert hooks
// and every tool and command refused with the holder's pid, and takes over within 15 seconds once the holder goes; a
// server that loses its lease stops every writer at once.
import assert from "node:assert/strict";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Session } from "@opencode/schema/session";
import {
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Scope,
} from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { reviewClaim } from "../../src/platform/claims.ts";
import { LEASE_FILE } from "../../src/records/lease/file.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { isolatedEnv } from "../env.ts";
import {
  globalSettings,
  harness,
  permissionEvent,
  present,
  repo,
  sealOf,
  settled,
  state,
} from "../harness.ts";
import type { Harness } from "../harness.ts";
import { expectWarnings, runPromise } from "../logs.ts";
import { sealJson } from "../plugin-support.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";

/** Every root the server lease covers in this test file: the default root, then the state root. */
const leaseRoots = [
  path.join(
    isolatedEnv(state, globalSettings).XDG_STATE_HOME,
    "opencode-directorate"
  ),
  state,
];

/** A live server process on this host other than this one: the test runner that started it. */
const holder = process.ppid;

/** Places another live server's lease in every covered root, freshly heartbeaten at `at`. */
const plantForeign = (at: number) => {
  for (const root of leaseRoots) {
    const file = path.join(root, LEASE_FILE);

    mkdirSync(root, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        acquiredAt: at,
        host: hostname(),
        pid: holder,
        token: `planted-${holder}`,
      })
    );
    utimesSync(file, new Date(at), new Date(at));
  }
};

/** The other server goes: its lease files with it. */
const removeForeign = () => {
  for (const root of leaseRoots) {
    rmSync(path.join(root, LEASE_FILE), { force: true });
  }
};

// A test's foreign server goes with the test.
afterEach(removeForeign);

const elsewhere = new RegExp(
  `already running in OpenCode server process ${holder}\\b`,
  "u"
);

/** Runs `body` on a test clock, with a runner for the plugin and a way to move the clock on. */
const onTestClock = (
  body: (clock: {
    readonly adjust: (duration: Duration.Input) => Promise<void>;
    readonly load: (dir: string) => Promise<Harness>;
    readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  }) => Promise<void>
) =>
  runPromise(
    Effect.gen(function* testClock() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context<never>();

      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.runPromiseWith(context)(effect);

      const adjust = (duration: Duration.Input) =>
        run(TestClock.adjust(duration));

      yield* Effect.promise(() =>
        body({
          adjust,
          load: async (dir) => {
            const loaded = await harness(dir, undefined, run);
            await settled(adjust);

            return loaded;
          },
          run,
        })
      );
    }).pipe(Effect.provide(TestClock.layer()))
  );

/** Yields to real I/O with a live timeout; Station timers still run on the test's clock. */
const eventually = async (done: () => boolean | Promise<boolean>) => {
  const finished = await runPromise(
    Effect.gen(function* waitForStation() {
      const check = Effect.promise(() => Promise.resolve(done()));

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

test("a second server's activation stands by: hooks are inert, a tool and a command name the holder, and it takes over within 15 seconds once the holder goes", () =>
  onTestClock(async ({ adjust, load, run }) => {
    plantForeign(Date.now());

    const h = await load(repo());

    await assert.rejects(
      h.call("directorate_seal", {
        mode: "default",
        target: { kind: "local" },
      }),
      elsewhere
    );
    const review = present(h.commands.get("directorate-review"));
    await assert.rejects(
      run(
        review.execute({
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

    removeForeign();
    await adjust("15 seconds");
    await settled(adjust);

    const sealed = await h.call("directorate_seal", {
      mode: "default",
      target: { kind: "local" },
    });

    assert.ok(sealOf(sealed.content));
    assert.equal(
      await decide(h, "build", "directorate_auditor"),
      "deny",
      "the access hook runs once this server holds the lease"
    );
  }));

test("a server that loses its lease stops every writer at once and stands by, naming the new holder", () =>
  onTestClock(async ({ adjust, load, run }) => {
    expectWarnings(/this server lost its lease/u);

    const h = await load(repo());

    const sealed = await h.call("directorate_seal", {
      mode: "default",
      target: { kind: "local" },
    });

    const seal = SealIdSchema.make(sealOf(sealed.content));

    const holderOf = () =>
      run(
        useProcessClaims((claims) => claims.holderOf(reviewClaim(seal))).pipe(
          Effect.provide(writerCapabilities)
        )
      );

    await h.call("directorate_diff", { seal });
    assert.ok(await holderOf(), "the review's writer runs here");

    // Another server took the lease over (this one stalled past the stale bound): the next heartbeat finds it. The
    // heartbeat reads the lease file in real time, outside any actor, so wait for the fail-stop itself.
    plantForeign(Date.now());
    await adjust("15 seconds");
    await eventually(async () => (await holderOf()) === undefined);
    await settled(adjust);

    assert.equal(await holderOf(), undefined, "the review's writer stopped");
    await assert.rejects(h.call("directorate_ledger_list", {}), elsewhere);
  }));

test("a server whose lease vanished stops every writer and stands by until its next check, then takes the lease again", () =>
  onTestClock(async ({ adjust, load, run }) => {
    expectWarnings(/this server lost its lease/u);

    const h = await load(repo());

    const sealed = await h.call("directorate_seal", {
      mode: "default",
      target: { kind: "local" },
    });

    const seal = SealIdSchema.make(sealOf(sealed.content));

    const holderOf = () =>
      run(
        useProcessClaims((claims) => claims.holderOf(reviewClaim(seal))).pipe(
          Effect.provide(writerCapabilities)
        )
      );

    await h.call("directorate_diff", { seal });
    assert.ok(await holderOf());

    // Someone removed this server's lease: the next heartbeat finds it gone.
    removeForeign();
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
  }));

/** A seal's children as stored now: each run's call and status. */
const childrenOf = (seal: string) =>
  Schema.decodeSync(
    Schema.fromJsonString(
      Schema.Struct({
        children: Schema.Array(
          Schema.Struct({ call: Schema.String, status: Schema.String })
        ),
      })
    )
  )(readFileSync(path.join(state, seal, "seal.json"), "utf-8")).children;

test("a dropped subscription resumes live delivery after 5 seconds without settling from the gap", () =>
  onTestClock(async ({ adjust, load }) => {
    expectWarnings(/the host's event stream failed/u);

    const h = await load(repo());

    const sealed = await h.call("directorate_seal", {
      mode: "default",
      target: { kind: "local" },
    });

    const seal = sealOf(sealed.content);

    await h.launch(
      "c1",
      "directorate_auditor",
      "seal: x\nquestion: q1",
      "a",
      "running"
    );
    h.projectOutcome("started", "a");

    h.bus.drop();
    await settled(adjust);

    // The Auditor finishes while nothing listens: the host records it; no event reaches the plugin.
    h.projectOutcome("succeeded", "a");
    assert.deepEqual(childrenOf(seal), [{ call: "c1", status: "running" }]);

    // Resubscribing does not turn a host record into live settlement evidence.
    await adjust("5 seconds");
    await settled(adjust);
    assert.deepEqual(childrenOf(seal), [{ call: "c1", status: "running" }]);
    await h.execution("succeeded", "a");
    // The bus acknowledges a pull; the Station's queued handler writes the record afterward.
    await eventually(() => childrenOf(seal)[0]?.status === "completed");
    assert.deepEqual(childrenOf(seal), [{ call: "c1", status: "completed" }]);
  }));

/** Who holds `seal`'s review writer now, if anyone. */
const reviewHolder = (seal: string) =>
  runPromise(
    useProcessClaims((claims) =>
      claims.holderOf(reviewClaim(SealIdSchema.make(seal)))
    ).pipe(Effect.provide(writerCapabilities))
  );

/** Seals a review on `h` and brings its writer up there. */
const openReview = async (h: Harness) => {
  const sealed = await h.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);
  await h.call("directorate_diff", { seal });

  return seal;
};

const overlap = (h: Harness) => {
  const { commandsLayer, deny, dir, existing, ids, run } = h.built;

  return harness(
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

test("repeating an explicit diff read or coverage disposition does not rewrite the seal", async () => {
  const dir = repo();
  writeFileSync(
    path.join(dir, "src/wide.ts"),
    `${Array.from(
      { length: 300 },
      (_, i) => `export const v${i} = "${"x".repeat(400)}"`
    ).join("\n")}\n`
  );

  const [fs, paths] = await runPromise(
    Effect.all([FileSystem.FileSystem, Path.Path]).pipe(
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
    )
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

  const run: typeof runPromise = (effect, options) =>
    runPromise(
      effect.pipe(Effect.provideService(FileSystem.FileSystem, witnessed)),
      options
    );

  const h = await harness(dir, undefined, run);

  const opened = await h.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(opened.content);
  writes = 0;

  const diff = { regions: ["R1"], seal };
  await h.call("directorate_diff", diff);
  assert.equal(writes, 1, "the first reader writes a receipt");
  await h.call("directorate_diff", diff);
  assert.equal(writes, 1, "an identical reader receipt writes nothing");
  await h.call(
    "directorate_diff",
    diff,
    "directorate_auditor",
    "another-reader"
  );
  assert.equal(writes, 2, "a different reader writes its own receipt");

  const coverage = {
    disposition: "skipped",
    note: "Out of scope",
    regions: ["R2"],
    seal,
  };

  await h.call("directorate_coverage", coverage);
  assert.equal(writes, 3, "the first disposition writes");
  await h.call("directorate_coverage", coverage);
  assert.equal(
    writes,
    3,
    "an identical coverage disposition and note writes nothing"
  );
  await h.call("directorate_coverage", {
    ...coverage,
    note: "Deferred to another review",
  });
  assert.equal(writes, 4, "a changed note writes");

  const wide = present(
    sealJson(seal).regions.find((r) => r.file === "src/wide.ts")
  ).id;

  const page = { regions: [wide], seal };
  const first = await h.call("directorate_diff", page);
  assert.match(first.content, /continues: /u);
  assert.equal(writes, 5, "the first partial page writes its offset");
  const second = await h.call("directorate_diff", page);
  assert.match(second.content, /continued from body line/u);
  assert.equal(writes, 6, "a changed offset writes");
});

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
    "seal: x\nquestion: q1",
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
  assert.deepEqual(childrenOf(seal), [{ call: "c1", status: "completed" }]);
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
