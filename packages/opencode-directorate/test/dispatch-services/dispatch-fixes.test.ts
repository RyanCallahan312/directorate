import { afterEach, test } from "bun:test";
// Dispatch's hooks and session-event consumer act only on what the door committed: a launch or a child link the seal
// failed to save is neither sent on nor bound.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  PlatformError,
  Queue,
  Ref,
  Schema,
  Stream,
} from "effect";

import { Actor } from "../../src/agents/agent.ts";
import { platformLayer } from "../../src/composition.ts";
import { LaunchOrigins } from "../../src/dispatch/dispatch.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { Host } from "../../src/platform/platform.ts";
import { RecordCommit, Records } from "../../src/records/records.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import {
  BackgroundWrite,
  ReviewDoor,
  SessionRouting,
} from "../../src/seal/seal.ts";
import { createSeal } from "../capture-fixtures.ts";
import { coldReviewLayer } from "../cold-prep.ts";
import { dispatchConsumer } from "../dispatch-property-support.ts";
import { makeScratchDir, scopedTest, writeText } from "../effect-test.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { fixtureGit, initFixtureRepo } from "../git-fixture.ts";
import { expectWarnings, verifyLogs } from "../logs.ts";
import { recordFixture } from "../record-fixture.ts";

afterEach(verifyLogs);

const present = <T>(value: T | null | undefined): T => {
  assert.ok(value !== undefined && value !== null, "expected a value");

  return value;
};

const testPlatform = (state: string) =>
  platformLayer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: state })
      )
    )
  );

const repo = Effect.fnUntraced(function* repo() {
  const dir = yield* makeScratchDir("directorate-repo-", { realPath: true });
  const path = yield* Path.Path;
  const file = path.join(dir, "src/a.ts");

  initFixtureRepo(dir);
  yield* writeText(file, "export const a = 1\n");
  fixtureGit(dir, ["add", "."]);
  fixtureGit(dir, ["commit", "-qm", "init"]);
  yield* writeText(file, "export const a = 2\n");

  return dir;
});

const LEAD = SessionIdSchema.make("ses_lead");
const lead = Actor.make({ agent: "directorate_liaison", session: LEAD });

test(
  "a launch's origin can be taken only once and disappears from the parent lookup",
  scopedTest(function* takeLaunchOrigin() {
    const state = yield* makeScratchDir("directorate-state-");

    yield* Effect.gen(function* takeOriginOnce() {
      const launches = yield* LaunchOrigins;
      const door = yield* ReviewDoor;
      const store = yield* recordFixture;
      const call = CallIdSchema.make("call");
      const seal = SealIdSchema.make("directorate-20260101000000-aaaaaa");

      // An origin is the review's own: the seal is stored.
      yield* store.create(
        seal,
        store.commit(seal, {
          ledger: emptyLedger,
          out: undefined,
          seal: bareSeal({ id: seal, ownerSession: LEAD }),
        })
      );

      // A launch is recorded once the registration's write ran on its review, which then runs here.
      yield* door.mutate(seal, BackgroundWrite.make({}), () =>
        Effect.succeed({ out: undefined })
      );
      yield* launches.launch(call, seal, LEAD);
      assert.deepEqual(yield* launches.launchesBy(LEAD), new Set([seal]));

      const taken = yield* Effect.all(
        [launches.takeOrigin(call), launches.takeOrigin(call)],
        { concurrency: "unbounded" }
      );

      assert.deepEqual(
        taken.filter((origin) => origin !== undefined),
        [seal]
      );
      assert.deepEqual(yield* launches.launchesBy(LEAD), new Set());
    }).pipe(
      Effect.provide(coldReviewLayer),
      // SAFETY: recording and taking launch origins reaches no host domain.
      Effect.provideService(Host, fromPartial<Plugin.Context>({})),
      Effect.provide(testPlatform(state))
    );
  })
);

test("stored Dispatch preserves optional time decoding and encoded key order", () => {
  const decode = Schema.decodeUnknownSync(Dispatch);
  const encode = Schema.encodeSync(Dispatch);

  const stored = {
    agent: "directorate_auditor",
    call: "call",
    lens: "correctness",
    prompt: "lens: correctness\nquestion: q",
    startedAt: "2026-01-01T00:00:00.000Z",
    status: "failed",
  };

  assert.equal(JSON.stringify(encode(decode(stored))), JSON.stringify(stored));

  const absent = decode({ ...stored, endedAt: undefined });
  assert.equal(absent.endedAt, undefined);
  assert.equal(JSON.stringify(encode(absent)), JSON.stringify(stored));
  assert.throws(() => decode({ ...stored, endedAt: null }));

  const ended = decode({ ...stored, endedAt: "2026-01-01T01:00:00+01:00" });
  assert.equal(
    JSON.stringify(encode(ended)),
    '{"agent":"directorate_auditor","call":"call","endedAt":"2026-01-01T00:00:00.000Z","lens":"correctness","prompt":"lens: correctness\\nquestion: q","startedAt":"2026-01-01T00:00:00.000Z","status":"failed"}'
  );
});

/** The Liaison's subagent call `id`, as the subagent tool's execute.before sees it. */
const subagentCall = (id: string) => ({
  agent: "directorate_liaison",
  id,
  input: {
    agent: "directorate_auditor",
    description: "probe",
    prompt: "lens: correctness\nquestion: q",
  },
  sessionID: LEAD,
  tool: "subagent",
});

/** The subagent tool returning for call `id`, naming the child session it started. */
const subagentReturned = (
  id: string,
  session: string,
  reported = "running",
  text = reported
) => ({
  id,
  result: {
    content: `<subagent sessionID="${session}" state="${text}">`,
    metadata: { metadata: { sessionID: session, status: reported } },
  },
  sessionID: LEAD,
  status: "completed",
  tool: "subagent",
});

/** session.created's data for an Auditor child of LEAD, titled as its launch. */
const childCreated = (session: string, title: string) => ({
  agent: "directorate_auditor",
  parentID: LEAD,
  sessionID: session,
  title,
});

type ChildCreated = ReturnType<typeof childCreated>;

type EventData = ChildCreated | { reason: string; sessionID: string };

interface BusEvent {
  created: number;
  data: EventData;
  type: string;
}

/** No session the test did not create exists. */
const SessionNotFound = Schema.TaggedStruct("Session.NotFoundError", {
  sessionID: Schema.String,
});

type HookHandler = (
  event: ReturnType<typeof subagentCall> | ReturnType<typeof subagentReturned>
) => Effect.Effect<void>;

/** A host with only what dispatch reaches: tool hooks, one event bus served an event per pull, and sessions. */
const fakeHost = Effect.gen(function* fakeHost() {
  const hooks = new Map<string, HookHandler>();
  /** Sessions the plugin stopped, in order. */
  const interrupted: string[] = [];

  const queue = yield* Queue.unbounded<{
    event: BusEvent;
    handled: Deferred.Deferred<true>;
  }>();

  const current = yield* Ref.make(Option.none<Deferred.Deferred<true>>());

  // The consumer asking for the next event means it finished the previous one.
  const next = Effect.gen(function* next() {
    const previous = yield* Ref.get(current);

    if (Option.isSome(previous)) {
      yield* Deferred.succeed(previous.value, true);
    }

    const item = yield* Queue.take(queue);
    yield* Ref.set(current, Option.some(item.handled));

    return item.event;
  });

  const ctx = {
    event: { subscribe: () => Stream.fromEffectRepeat(next) },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.fail(SessionNotFound.make({ sessionID })),
      instructions: {
        entry: {
          list: () => Effect.succeed([]),
          put: () => Effect.void,
          remove: () => Effect.void,
        },
      },
      interrupt: ({ sessionID }: { sessionID: string }) =>
        Effect.sync(() => {
          interrupted.push(sessionID);
        }),
    },
    tool: {
      hook: (name: string, handler: HookHandler) =>
        Effect.sync(() => {
          hooks.set(name, handler);
        }),
    },
  };

  /** Resolves once the consumer has handled the event. */
  const emit = Effect.fnUntraced(function* emitted(
    type: string,
    data: EventData,
    created?: number
  ) {
    const handled = yield* Deferred.make<true>();
    yield* Queue.offer(queue, {
      event: { created: created ?? 0, data, type },
      handled,
    });
    yield* Deferred.await(handled);
  });

  // SAFETY: dispatch and the Review ports touch only the host domains above.
  const host = fromPartial<Plugin.Context>(ctx);

  return {
    emit,
    hook: (name: string) => present(hooks.get(name)),
    host,
    interrupted,
  };
});

/** Records whose seal.json writes fail while `failing` holds, as a full disk or a revoked permission would. */
const failingRecords = Effect.fnUntraced(function* recordsFailingOnDemand(
  failing: Ref.Ref<boolean>
) {
  const real = yield* FileSystem.FileSystem;

  const fs = FileSystem.FileSystem.of({
    ...real,
    rename: (from, to) =>
      Effect.flatMap(Ref.get(failing), (fail) =>
        fail && to.endsWith("seal.json")
          ? Effect.fail(
              PlatformError.badArgument({
                description: `refused to replace ${to}`,
                method: "rename",
                module: "FileSystem",
              })
            )
          : real.rename(from, to)
      ),
  });

  return Layer.fresh(Records.services).pipe(
    Layer.provide(Layer.succeed(FileSystem.FileSystem, fs))
  );
});

/** A sealed review owned by LEAD, with dispatch registered over a door whose seal saves fail on demand. */
const withDispatch = async <A, E>(
  body: (
    env: Effect.Success<typeof fakeHost> & {
      failing: Ref.Ref<boolean>;
      seal: SealId;
    }
  ) => Effect.Effect<
    A,
    E,
    LaunchOrigins | SessionRouting | Records | RecordCommit
  >
) =>
  await scopedTest(function* withDispatchFixtures() {
    const state = yield* makeScratchDir("directorate-state-");
    const dir = yield* repo();

    return yield* Effect.gen(function* dispatchTest() {
      const seal = yield* createSeal({
        mode: "standard",
        owner: lead,
        repo: dir,
        target: { kind: "local" },
      });

      const failing = yield* Ref.make(false);
      const records = yield* failingRecords(failing);
      const fake = yield* fakeHost;

      return yield* Effect.gen(function* registered() {
        const routing = yield* SessionRouting;
        yield* routing.hintSession(LEAD, seal.id);
        yield* dispatchConsumer;

        return yield* body({ ...fake, failing, seal: seal.id });
      }).pipe(
        Effect.scoped,
        Effect.provide(coldReviewLayer.pipe(Layer.provideMerge(records))),
        Effect.provideService(Host, fake.host)
      );
    }).pipe(Effect.provide(testPlatform(state)));
  })();

test("a launch the seal failed to save is not sent on: its input is unchanged and no run is recorded", async () => {
  expectWarnings(/could not register \S+ in [\s\S]*refused to replace/u);

  await withDispatch(({ failing, hook, seal }) =>
    Effect.gen(function* failedLaunch() {
      const store = yield* Records;
      const rejected = subagentCall("c-rejected");

      yield* Ref.set(failing, true);
      yield* hook("execute.before")(rejected);
      yield* Ref.set(failing, false);

      assert.deepEqual(rejected.input, subagentCall("c-rejected").input);
      assert.deepEqual((yield* store.load(seal)).children, []);

      const saved = subagentCall("c-saved");
      yield* hook("execute.before")(saved);

      assert.equal(saved.input.description, "probe · c-saved");
      assert.deepEqual(
        (yield* store.load(seal)).children.map((c) => c.call),
        ["c-saved"]
      );
    })
  );
});

test("a child is bound to its review only once the seal saved its claim", async () => {
  expectWarnings(/could not link \S+ ses_child to [\s\S]*refused to replace/u);

  await withDispatch(({ emit, failing, hook, seal }) =>
    Effect.gen(function* claim() {
      const routing = yield* SessionRouting;
      const store = yield* Records;
      yield* hook("execute.before")(subagentCall("c-1"));

      yield* Ref.set(failing, true);
      yield* emit("session.created", childCreated("ses_child", "probe · c-1"));
      yield* Ref.set(failing, false);

      assert.equal(
        yield* routing.hintedSeal(SessionIdSchema.make("ses_child")),
        undefined
      );
      assert.equal((yield* store.load(seal)).children[0]?.session, undefined);

      yield* emit("session.created", childCreated("ses_child", "probe · c-1"));

      assert.equal(
        yield* routing.hintedSeal(SessionIdSchema.make("ses_child")),
        seal
      );
      assert.equal((yield* store.load(seal)).children[0]?.session, "ses_child");
    })
  );
});

test("a subagent result the seal failed to save does not bind the child it names", async () => {
  expectWarnings(
    /could not record subagent result in [\s\S]*refused to replace/u
  );

  await withDispatch(({ failing, hook, seal }) =>
    Effect.gen(function* result() {
      const routing = yield* SessionRouting;
      yield* hook("execute.before")(subagentCall("c-1"));

      yield* Ref.set(failing, true);
      yield* hook("execute.after")(subagentReturned("c-1", "ses_missed"));
      yield* Ref.set(failing, false);

      assert.equal(
        yield* routing.hintedSeal(SessionIdSchema.make("ses_missed")),
        undefined
      );

      yield* hook("execute.after")(subagentReturned("c-1", "ses_missed"));

      assert.equal(
        yield* routing.hintedSeal(SessionIdSchema.make("ses_missed")),
        seal
      );
    })
  );
});

test("a successful subagent hook records completion text ahead of conflicting child failure metadata", async () => {
  await withDispatch(({ hook, seal }) =>
    Effect.gen(function* conflictingReturn() {
      const store = yield* Records;
      yield* hook("execute.before")(subagentCall("c-conflict"));
      yield* hook("execute.after")(
        subagentReturned("c-conflict", "ses_conflict", "failed", "completed")
      );

      const child = present((yield* store.load(seal)).children[0]);
      assert.equal(child.session, "ses_conflict");
      assert.equal(child.status, "completed", "completion text wins");
    })
  );
});

test("an owner session shutdown is not a custody halt, but a user stop is", async () => {
  await withDispatch(({ emit, hook, seal }) =>
    Effect.gen(function* stopped() {
      const store = yield* Records;
      const before = yield* store.load(seal);

      yield* emit("session.execution.interrupted", {
        reason: "shutdown",
        sessionID: LEAD,
      });

      assert.deepEqual(
        yield* store.load(seal),
        before,
        "shutdown preserves owner custody"
      );

      yield* hook("execute.before")(subagentCall("c-1"));
      yield* emit("session.created", childCreated("ses_child", "probe · c-1"));
      const running = present((yield* store.load(seal)).children[0]);
      yield* emit(
        "session.execution.interrupted",
        { reason: "user", sessionID: "ses_child" },
        DateTime.toEpochMillis(running.startedAt)
      );

      const childStopped = yield* store.load(seal);
      assert.equal(childStopped.children[0]?.status, "failed");
      assert.equal(
        childStopped.halted,
        before.halted,
        "child stop does not halt"
      );

      yield* emit("session.execution.interrupted", {
        reason: "user",
        sessionID: LEAD,
      });

      assert.equal((yield* store.load(seal)).halted, true, "user stop halts");
    })
  );
});

test("a child that appears after its review was reported is stopped, not adopted, and its launch is let go", async () => {
  await withDispatch(({ emit, failing, hook, interrupted, seal }) =>
    Effect.gen(function* late() {
      const launches = yield* LaunchOrigins;
      const routing = yield* SessionRouting;
      const store = yield* Records;
      yield* hook("execute.before")(subagentCall("c-1"));

      assert.deepEqual(yield* launches.launchesBy(LEAD), new Set([seal]));

      const open = yield* store.load(seal);

      const publish = (yield* RecordCommit).commit(seal, {
        out: undefined,
        report: "the Directive",
        seal: open.withProtocol({ reportedAt: yield* DateTime.now }),
      });

      yield* Ref.set(failing, true);
      const refused = yield* Effect.flip(publish);
      assert.match(String(refused), /refused to replace .*seal\.json/u);
      assert.equal((yield* store.load(seal)).reportedAt, undefined);
      yield* Ref.set(failing, false);
      yield* publish;

      assert.equal(yield* launches.lingering(seal), true);

      yield* emit(
        "session.created",
        childCreated("ses_other", "probe · not-this-call")
      );

      assert.deepEqual(interrupted, [], "a different launch is not stopped");

      yield* emit("session.created", childCreated("ses_late", "probe · c-1"));

      assert.deepEqual(
        interrupted,
        ["ses_late"],
        "the exact late child is stopped"
      );
      assert.equal(
        yield* routing.hintedSeal(SessionIdSchema.make("ses_late")),
        undefined
      );
      assert.equal((yield* store.load(seal)).children[0]?.session, undefined);

      // The subagent tool returns for the launch: its origin is taken, and the child it names is stopped again.
      yield* hook("execute.after")(subagentReturned("c-1", "ses_late"));

      assert.deepEqual(interrupted, ["ses_late", "ses_late"]);
      assert.equal(yield* launches.lingering(seal), false);
      assert.deepEqual(yield* launches.launchesBy(LEAD), new Set());
    })
  );
});
