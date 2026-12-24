import { afterEach, onTestFinished, spyOn, test } from "bun:test";
// `readHostSessionActivity` against a host that stamps its session records the way OpenCode projects them: an execution's start takes
// its event's millisecond, and each end lands strictly after the previous end, even within one millisecond. So after two
// ends and a new start in one millisecond, the record shows a start older than the last end while the session executes.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import { Agent } from "@opencode/schema/agent";
import { Location } from "@opencode/schema/location";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  Cause,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { Liaison } from "../../src/agents/agent.ts";
import { warnUnlessInterrupted } from "../../src/platform/error.ts";
import { sha256 } from "../../src/platform/hash.ts";
import {
  hostIdleMessages,
  hostLocationKey,
  hostSessionIdleAt,
  isHostSessionIdle,
  isHostSessionOrphaned,
  isHostSessionRunning,
  readHostSessionActivity,
} from "../../src/platform/host/records.ts";
import {
  ActivationAdmission,
  bindHostAdapter,
  Host,
  nodeLayer,
  ProcessIdentity,
  ToolCatalog,
} from "../../src/platform/platform.ts";
import { sortedFields } from "../../src/platform/stored.ts";
import { decodeUtf8 } from "../../src/platform/utf8.ts";
import { hostResult } from "../host-failure.ts";
import {
  expectWarnings,
  runPromise,
  runPromiseExit,
  verifyLogs,
} from "../logs.ts";
import { stubToolContext } from "../tool-context.ts";

afterEach(verifyLogs);

const SESSION = Session.ID.make("ses_activity");

/** The session as the host records it, and whether this process is executing it. */
interface SessionRecord {
  busy?: number;
  executing: boolean;
  idle?: number;
  outcome?: "succeeded" | "failed";
}

const makeHost = Effect.gen(function* makeHost() {
  const record: SessionRecord = { executing: false };
  const readFailure = new Tool.Error({ message: "fresh record unavailable" });
  const waitFailure = new Tool.Error({ message: "wait unavailable" });
  let failRead = false;
  let failWait = false;

  /** Signals each wait that finds the session executing; it then returns only once `release` is done. */
  const waiting = yield* Deferred.make<true>();
  let release = yield* Deferred.make<true>();

  const ctx = {
    session: {
      get: () =>
        Effect.suspend(() =>
          failRead
            ? Effect.fail(readFailure)
            : Effect.sync(() => {
                const outcomeFields = record.outcome
                  ? { outcome: record.outcome }
                  : {};

                return {
                  agent: "build",
                  id: SESSION,
                  location: { directory: "/test" },
                  ...outcomeFields,
                  time: {
                    busy:
                      record.busy === undefined
                        ? undefined
                        : DateTime.makeUnsafe(record.busy),
                    idle:
                      record.idle === undefined
                        ? undefined
                        : DateTime.makeUnsafe(record.idle),
                  },
                };
              })
        ),
      // Returns at once unless the session is executing in this process.
      wait: () =>
        Effect.suspend(() => {
          if (failWait) {
            return Effect.fail(waitFailure);
          }

          return record.executing
            ? Deferred.succeed(waiting, true).pipe(
                Effect.andThen(Deferred.await(release))
              )
            : Effect.void;
        }),
    },
  };

  // SAFETY: `readHostSessionActivity` touches only the session domain above.
  const host: Plugin.Context = fromPartial<Plugin.Context>(ctx);

  return {
    failReads: () => {
      failRead = true;
    },
    failWaits: () => {
      failWait = true;
    },
    /** An execution ends as `outcome` at `at`: past the previous end, even within one millisecond. */
    finish: (at: number, outcome: "succeeded" | "failed") => {
      record.idle = Math.max(
        at,
        record.idle === undefined ? at : record.idle + 1
      );
      record.outcome = outcome;
      record.executing = false;
    },
    host,
    /** The session's record as the host shows it now. */
    read: hostResult(host.session.get.bind(host.session), {
      sessionID: SESSION,
    }),
    readFailure,
    /** Lets every wait return, and later ones block again. */
    release: Effect.gen(function* releaseWaits() {
      yield* Deferred.succeed(release, true);
      release = yield* Deferred.make<true>();
    }),
    /** A restart leaves the last start with no end and nothing executing it. */
    restart: () => {
      record.executing = false;
    },
    /** An execution starts at `at`: the record takes that millisecond. */
    start: (at: number) => {
      record.busy = at;
      record.executing = true;
    },
    waiting,
  };
});

type FakeHost = Effect.Success<typeof makeHost>;

const run = async <A, E>(body: (fake: FakeHost) => Effect.Effect<A, E>) =>
  await runPromise(
    makeHost.pipe(Effect.flatMap(body), Effect.provide(TestClock.layer()))
  );

/** Observe the session as read now, moving the test clock past the wait's timeout if it blocks. */
const observe = Effect.fnUntraced(function* observing(fake: FakeHost) {
  const fiber = yield* Effect.forkChild(
    fake.read.pipe(
      Effect.flatMap((info) => readHostSessionActivity(fake.host, info))
    )
  );

  yield* Effect.yieldNow;
  yield* TestClock.adjust("250 millis");

  return yield* Fiber.join(fiber);
});

const T = 1_000_000;

test("a start within the millisecond of two ends is executing, not idle", async () => {
  await run((fake) =>
    Effect.gen(function* sameMillisecond() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);

      const info = yield* fake.read;

      // The record shows a start older than the last end, yet the session is executing.
      assert.ok(
        DateTime.toEpochMillis(info.time.busy ?? DateTime.makeUnsafe(0)) <
          DateTime.toEpochMillis(info.time.idle ?? DateTime.makeUnsafe(0))
      );

      const act = yield* observe(fake);

      assert.ok(isHostSessionRunning(act));
      assert.ok(Option.isNone(hostSessionIdleAt(act)));
    })
  );
});

test("a settled session is idle at its last end", async () => {
  await run((fake) =>
    Effect.gen(function* settled() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);
      fake.finish(T, "failed");

      const act = yield* observe(fake);

      assert.ok(isHostSessionIdle(act));
      assert.deepEqual(
        Option.map(hostSessionIdleAt(act), DateTime.toEpochMillis),
        Option.some(T + 1)
      );
      assert.equal(act.session.outcome, "failed");
    })
  );
});

test("a session that settles during the wait is idle at its new end", async () => {
  await run((fake) =>
    Effect.gen(function* settlesDuringWait() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);

      const fiber = yield* Effect.forkChild(
        fake.read.pipe(
          Effect.flatMap((info) => readHostSessionActivity(fake.host, info))
        )
      );

      const waited = yield* Effect.raceFirst(
        Deferred.await(fake.waiting),
        Fiber.await(fiber).pipe(Effect.as(false))
      );

      assert.ok(waited, "activity answered without asking the host");
      fake.finish(T + 5, "failed");
      yield* fake.release;

      const act = yield* Fiber.join(fiber);

      assert.ok(isHostSessionIdle(act));
      assert.deepEqual(
        Option.map(hostSessionIdleAt(act), DateTime.toEpochMillis),
        Option.some(T + 5)
      );
      assert.equal(act.session.outcome, "failed");
    })
  );
});

test("a record read before a later turn ended answers with that turn's end", async () => {
  await run((fake) =>
    Effect.gen(function* staleRead() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);

      const before = yield* fake.read;

      fake.finish(T + 7, "failed");

      const act = yield* readHostSessionActivity(fake.host, before);

      assert.ok(isHostSessionIdle(act));
      assert.deepEqual(
        Option.map(hostSessionIdleAt(act), DateTime.toEpochMillis),
        Option.some(T + 7)
      );
      assert.equal(act.session.outcome, "failed");
    })
  );
});

test("a start a restart left with no end is orphaned", async () => {
  await run((fake) =>
    Effect.gen(function* orphaned() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T + 3);
      fake.restart();

      const act = yield* observe(fake);

      assert.ok(isHostSessionOrphaned(act));
    })
  );
});

test("a start in the millisecond of its only end, left by a restart, reads as settled", async () => {
  await run((fake) =>
    Effect.gen(function* orphanedSameMillisecond() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T);
      fake.restart();

      const act = yield* observe(fake);

      // Equal times on both reads: the host's record cannot tell this from a turn that ended, so it reads as idle.
      assert.ok(isHostSessionIdle(act));
    })
  );
});

test("a session executing with its start after its last end is running", async () => {
  await run((fake) =>
    Effect.gen(function* running() {
      fake.start(T);
      fake.finish(T, "succeeded");
      fake.start(T + 3);

      const act = yield* observe(fake);

      assert.ok(isHostSessionRunning(act));
    })
  );
});

test("a typed wait failure returns the original record without trying to reread", async () => {
  await run((fake) =>
    Effect.gen(function* waitFailed() {
      const prior = yield* fake.read;

      fake.failWaits();
      fake.failReads();

      const observed = yield* readHostSessionActivity(fake.host, prior);

      assert.ok(isHostSessionRunning(observed));
      assert.equal(observed.session, prior);
    })
  );
});

test("a successful quiet probe does not recover failure of the fresh record read", async () => {
  await run((fake) =>
    Effect.gen(function* readFailed() {
      const prior = yield* fake.read;

      fake.failReads();

      const error = yield* readHostSessionActivity(fake.host, prior).pipe(
        Effect.flip
      );

      assert.equal(error.cause, fake.readFailure);
    })
  );
});

const messageTime = (at: number) => ({ created: DateTime.makeUnsafe(at) });

test("turns select idle messages only, preserving input order rather than sorting by timestamp", () => {
  const idle = SessionMessage.Idle.make({
    id: SessionMessage.ID.make("msg_first"),
    outcome: "interrupted",
    time: messageTime(30),
    type: "idle",
  });

  const laterInInput = SessionMessage.Idle.make({
    id: SessionMessage.ID.make("msg_last"),
    outcome: "failed",
    time: messageTime(10),
    type: "idle",
  });

  const user = SessionMessage.User.make({
    id: SessionMessage.ID.make("msg_user"),
    text: "a request",
    time: messageTime(20),
    type: "user",
  });

  const synthetic = SessionMessage.Synthetic.make({
    id: SessionMessage.ID.make("msg_notice"),
    text: "a notice",
    time: messageTime(40),
    type: "synthetic",
  });

  assert.deepEqual(hostIdleMessages([idle, user, synthetic, laterInInput]), [
    idle,
    laterInInput,
  ]);
});

test("location keys retain both the directory and the workspace without interpreting path text", () => {
  const directory = '/same/../same/quoted"directory';
  const decode = Schema.decodeUnknownSync(Location.Ref);
  const without = hostLocationKey(decode({ directory }));
  assert.equal(without, JSON.stringify([directory, ""]));
  assert.equal(hostLocationKey(decode({ directory })), without);
  const workspaceID = "wrk_example";
  const within = hostLocationKey(decode({ directory, workspaceID }));
  assert.equal(within, JSON.stringify([directory, workspaceID]));
  assert.notEqual(within, without);
});

test("hook supervision warns on failures, but a mixed cause keeps just the interrupt reasons", async () => {
  expectWarnings(/\[directorate\] boundary: .*visible/u);

  await runPromise(
    Effect.sync(() => {
      throw new Error("visible");
    }).pipe(warnUnlessInterrupted("boundary"))
  );

  const interrupted = Cause.interrupt(42);

  const mixed = Cause.fromReasons([
    ...Cause.fail(new Error("would warn")).reasons,
    ...interrupted.reasons,
  ]);

  const exit = await runPromiseExit(
    Effect.failCause(mixed).pipe(warnUnlessInterrupted("boundary"))
  );

  assert.ok(Exit.isFailure(exit));
  assert.deepEqual(exit.cause.reasons, interrupted.reasons);
});

test("sorting a stored struct preserves checked fields and omitted keys", () => {
  const counts = { z: Schema.Int };

  const fields = Schema.Struct(
    sortedFields({
      ...counts,
      a: Schema.optionalKey(Schema.String),
      m: Schema.Literal("mode"),
    })
  );

  const json = Schema.fromJsonString(fields);

  assert.equal(
    Schema.encodeSync(json)({ a: "a", m: "mode", z: 2 }),
    '{"a":"a","m":"mode","z":2}'
  );
  assert.equal(
    Schema.encodeSync(json)({ m: "mode", z: 2 }),
    '{"m":"mode","z":2}'
  );
  assert.throws(() => Schema.decodeSync(json)('{"m":"mode","z":2.5}'));
});

test("host UTF-8 preserves a BOM and replaces invalid bytes; hashes still use the exact input bytes", async () => {
  const input = Uint8Array.of(239, 187, 191, 255);
  assert.equal(decodeUtf8(input), "\uFEFF\uFFFD");
  assert.equal(
    await runPromise(sha256(input).pipe(Effect.provide(nodeLayer))),
    "3a65a09d5d0864601ff6a4d19cbc2538512174ddd5ee6877be8edab24a6b009b"
  );
});

test("only ESRCH from the local PID probe proves the process is gone", async () => {
  const host = await runPromise(
    ProcessIdentity.use((identity) => Effect.succeed(identity.host)).pipe(
      Effect.provide(nodeLayer)
    )
  );

  assert.ok(host.length > 0, "live process identity exposes a host name");

  const probe = ProcessIdentity.use((identity) =>
    identity.isAlive(process.pid)
  ).pipe(Effect.provide(nodeLayer));

  assert.equal(await runPromise(probe), true);

  let code: string | undefined;

  const kill = spyOn(process, "kill").mockImplementation(
    (...[pid, signal]: Parameters<typeof process.kill>) => {
      assert.equal(pid, process.pid);
      assert.equal(signal, 0);

      throw Object.assign(new Error("probe failed"), { code });
    }
  );

  onTestFinished(() => {
    kill.mockRestore();
  });

  const assertProbe = async (reason: string | undefined, alive: boolean) => {
    code = reason;
    assert.equal(await runPromise(probe), alive);
  };

  await assertProbe("ESRCH", false);
  await assertProbe("EPERM", true);
  await assertProbe(undefined, true);

  assert.equal(kill.mock.calls.length, 3);
});

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0];

test("the tool catalog publishes default harness and lockdown policies and replaces a declaration by name", async () => {
  await runPromise(
    Effect.gen(function* catalogPolicy() {
      const catalog = yield* ToolCatalog;

      // SAFETY: no editor transform or tool invocation runs in this test.
      const host = fromPartial<Plugin.Context>({});

      const bound = yield* bindHostAdapter<never>().pipe(
        Effect.provideService(Host, host)
      );

      const spec = {
        description: "fixture",
        *execute() {
          return yield* Effect.succeed({ content: "ok" });
        },
        input: Schema.Struct({}),
        name: "directorate_example",
      };

      yield* bound.tools((tool) => {
        tool(spec);
        tool({ ...spec, name: "outside_namespace" });
      });
      assert.equal(yield* catalog.harness(spec.name), true);
      assert.equal(yield* catalog.harness("outside_namespace"), false);
      assert.equal(yield* catalog.keeps(Liaison.id, spec.name), false);

      yield* bound.tools((tool) => {
        tool({ ...spec, harness: false, lockdown: [Liaison] });
      });
      assert.equal(yield* catalog.harness(spec.name), false);
      assert.equal(yield* catalog.keeps(Liaison.id, spec.name), true);
      assert.equal(yield* catalog.keeps("build", spec.name), false);
    }).pipe(Effect.provide(ToolCatalog.layer))
  );
});

test("tool admission, permission and execution preserve an existing host tool error", async () => {
  await runPromise(
    Effect.gen(function* failingTool() {
      const calls: unknown[] = [];
      const original = new Tool.Error({ message: "already a host error" });
      const tools: Tool.Info[] = [];

      // SAFETY: this adapter only accesses the permission domain.
      const host = fromPartial<Plugin.Context>({
        permission: {
          assert: ({
            action,
            resources,
          }: Parameters<Plugin.Context["permission"]["assert"]>[0]) =>
            Effect.sync(() => {
              calls.push([action, resources]);
            }),
        },
      });

      const ctx = {
        agent: Agent.ID.make("directorate_liaison"),
        id: Tool.CallID.make("call"),
        messageID: SessionMessage.ID.make("msg_id"),
        ...stubToolContext,
        sessionID: SESSION,
      };

      const bound = yield* bindHostAdapter<never>().pipe(
        Effect.provideService(Host, host),
        Effect.provideService(ActivationAdmission, {
          admit: () =>
            Effect.sync(() => {
              calls.push("admit");
            }),
          serving: () => Effect.succeed(true),
        })
      );

      const input = Schema.Struct({
        files: Schema.Array(Schema.String),
        seal: Schema.String,
      });

      const execute = function* execute(
        _input: typeof input.Type,
        _context: Tool.Context,
        name: string
      ) {
        calls.push(["body", name]);

        return yield* original;
      };

      const edit = yield* bound.tools((tool) => {
        tool({
          description: "test tool",
          execute,
          files: ({ files }) => files,
          input,
          name: "exact_tool",
        });
      });

      // SAFETY: the transform only calls add.
      edit(
        fromPartial<Editor>({
          add: (info: Tool.Info) => tools.push(info),
        })
      );
      const [tool] = tools;
      assert.ok(tool);

      const error = yield* tool
        .execute({ files: ["a", "b"], seal: "seal" }, ctx)
        .pipe(Effect.flip);

      assert.equal(error, original);
      assert.deepEqual(calls, [
        "admit",
        ["exact_tool", ["seal", "a", "b"]],
        ["body", "exact_tool"],
      ]);
    }).pipe(Effect.provide(ToolCatalog.layer))
  );
});
