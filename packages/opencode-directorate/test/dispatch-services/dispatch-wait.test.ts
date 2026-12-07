import { afterEach, test } from "bun:test";
// directorate_wait follows the review through ReviewObservation.observe: a committed change or a budget phase move wakes it at
// once, and it never polls the store. The port here is the live Review bureau with a stand-in observe in front that
// counts what it shows: the committed seal first, again on each commit, and on each phase move.
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import type { Plugin } from "@opencode/plugin/effect";
import { Agent } from "@opencode/schema/agent";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import {
  Clock,
  ConfigProvider,
  DateTime,
  Effect,
  Fiber,
  Layer,
  Path,
  Queue,
  Stream,
  SubscriptionRef,
} from "effect";
import { TestClock } from "effect/testing";

import { platformLayer } from "../../src/composition.ts";
import type { Platform } from "../../src/composition.ts";
import { ReviewObservation, waitTool } from "../../src/dispatch/dispatch.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import { finished, returned } from "../../src/dispatch/settlement.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { bindHostAdapter, Host } from "../../src/platform/platform.ts";
import {
  RecordCommit,
  RecordCreation,
  Records,
} from "../../src/records/records.ts";
import type { ActiveSeal } from "../../src/records/records.ts";
import { reviewLayer } from "../../src/review/bureau.ts";
import { budget } from "../../src/review/window.ts";
import type { ToolCall } from "../../src/seal/door.ts";
import type { Seal } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import { BackgroundWrite, ReviewDoor } from "../../src/seal/seal.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { makeScratchDir } from "../scratch.ts";
import { stubToolContext } from "../tool-context.ts";
import { wallSleep } from "../wall-sleep.ts";

afterEach(verifyLogs);

type ToolEditor = Parameters<
  Parameters<Plugin.Context["tool"]["transform"]>[0]
>[0];

const LEAD = SessionIdSchema.make("ses_wait-lead");
const A = SessionIdSchema.make("ses_wait-a");
const B = SessionIdSchema.make("ses_wait-b");

/** The review's clock starts here; its 10-minute budget drains from minute 5 and locks at minute 10. */
const T0 = DateTime.makeUnsafe("2026-03-03T09:00:00.000Z");

let unique = 0;

const running = (call: string, session: typeof A) =>
  new Dispatch({
    agent: "directorate_auditor",
    call: CallIdSchema.make(call),
    prompt: "question: q",
    session,
    startedAt: T0,
    status: "running",
  });

/** The host as far as Review and the tool adapter reach it. */
// SAFETY: Review and the adapter touch only the permission and session domains below.
const host = Object.assign(Object.create(null) as Plugin.Context, {
  permission: { assert: () => Effect.void },
  session: {
    get: () => Effect.undefined,
    instructions: {
      entry: {
        list: () => Effect.succeed([]),
        put: () => Effect.void,
        remove: () => Effect.void,
      },
    },
    interrupt: () => Effect.void,
  },
});

const services = (state: string, settings: string) =>
  reviewLayer.pipe(
    Layer.provideMerge(Layer.succeed(Host, host)),
    Layer.provideMerge(
      platformLayer.pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              DIRECTORATE_SETTINGS: settings,
              DIRECTORATE_STATE_DIR: state,
            })
          )
        )
      )
    )
  );

/** When `seal`'s budget phase moves on: drain, then lock (as `Window.phaseAt` places them for a 10-minute budget). */
const phaseBoundaries = (seal: Seal) => [
  DateTime.toEpochMillis(DateTime.add(seal.createdAt, { minutes: 5 })),
  DateTime.toEpochMillis(seal.deadline),
];

/**
 * An open review with two runs going, a port whose observe follows commits and phase moves, and Records that count
 * what reads them. `afterRead` runs once the wait's first read returns, before it starts observing.
 */
const setup = (
  afterRead: (commit: Commit) => Effect.Effect<void> = () => Effect.void,
  children = [running("call-a", A), running("call-b", B)]
) =>
  Effect.gen(function* setUp() {
    yield* TestClock.setTime(
      DateTime.toEpochMillis(DateTime.add(T0, { minutes: 1 }))
    );

    const real = yield* ReviewDoor;
    const store = yield* Records;
    const { create } = yield* RecordCreation;
    const revisions = yield* RecordCommit;

    const id = SealIdSchema.make(
      `directorate-20260303090000-${(unique += 1).toString(16).padStart(6, "0")}`
    );

    yield* create(
      id,
      revisions.commit(id, {
        ledger: emptyLedger,
        out: undefined,
        seal: bareSeal({
          budgetMinutes: 10,
          children,
          createdAt: T0,
          deadline: DateTime.add(T0, { minutes: 10 }),
          id,
          ownerSession: LEAD,
        }),
      })
    );

    /** Bumped after each commit: the review's committed version. */
    const version = yield* SubscriptionRef.make(0);
    /** Each element observe shows. */
    const shown = yield* Queue.unbounded<Seal>();
    const counts = { load: 0 };

    /** Tells observers the review committed a change. */
    const notify = SubscriptionRef.update(version, (n) => n + 1);

    /** Commits `change` to the seal, as a session event would, and tells observers. */
    const commit = (change: (s: Seal) => Seal | undefined) =>
      real
        .mutate(id, BackgroundWrite.make({}), ({ seal }) =>
          Effect.succeed({ out: undefined, seal: change(seal) })
        )
        .pipe(Effect.andThen(notify), Effect.orDie);

    const look = (sealId: SealId) =>
      Effect.gen(function* lookAt() {
        const seal = yield* store.load(sealId);

        return { phase: (yield* budget(seal.window)).phase, seal };
      });

    const observe = (sealId: SealId) =>
      Stream.unwrap(
        Effect.map(store.load(sealId), (opened) =>
          Stream.merge(
            SubscriptionRef.changes(version),
            Stream.fromIterable(phaseBoundaries(opened)).pipe(
              Stream.mapEffect((at) =>
                Clock.currentTimeMillis.pipe(
                  Effect.flatMap((now) => Effect.sleep(Math.max(0, at - now)))
                )
              )
            )
          )
        )
      ).pipe(
        Stream.mapEffect(() => look(sealId)),
        Stream.tap((seen) => Queue.offer(shown, seen.seal)),
        Stream.takeUntil((seen) => seen.seal.reportedAt !== undefined)
      );

    const observation = ReviewObservation.of({
      ...(yield* ReviewObservation),
      observe,
    });

    const door = ReviewDoor.of({
      ...real,
      read: <X, E, R>(
        sealId: SealId,
        call: ToolCall,
        body: (seal: Seal) => Effect.Effect<X, E, R>
      ) =>
        real.read(sealId, call, body).pipe(Effect.tap(() => afterRead(commit))),
    });

    const records = Records.of({
      ...store,
      load: (sealId: SealId) =>
        Effect.suspend(() => {
          counts.load += 1;

          return store.load(sealId);
        }),
    });

    const registered: Tool.Info[] = [];

    yield* Effect.gen(function* register() {
      const { tools } = yield* bindHostAdapter<
        Platform | Host | ReviewDoor | ReviewObservation | ActiveSeal
      >();

      const list = yield* tools((tool) => waitTool(tool));

      list(
        // SAFETY: the adapter only adds tools.
        Object.assign(Object.create(null) as ToolEditor, {
          add: (definition: Tool.Info) => registered.push(definition),
        })
      );
    }).pipe(
      Effect.provideService(ReviewDoor, door),
      Effect.provideService(ReviewObservation, observation),
      Effect.provideService(Records, records)
    );

    const [definition] = registered;
    assert.ok(definition);

    /** directorate_wait as the Liaison calls it, forked. */
    const wait = definition
      .execute(
        { seal: id },
        {
          agent: Agent.ID.make("directorate_liaison"),
          id: Tool.CallID.make("c-wait"),
          messageID: SessionMessage.ID.make("msg_wait"),
          ...stubToolContext,
          sessionID: Session.ID.make(LEAD),
        }
      )
      .pipe(
        Effect.map((out) => JSON.stringify(out)),
        Effect.forkChild
      );

    return { commit, counts, id, notify, shown, store, wait };
  });

type Commit = (change: (s: Seal) => Seal | undefined) => Effect.Effect<void>;

/** `effect`, failing the test after a second of real time instead of hanging on a wake that never came. */
const within = <A, E>(effect: Effect.Effect<A, E>, what: string) =>
  Effect.raceFirst(
    effect,
    wallSleep(1000).pipe(Effect.andThen(Effect.die(`${what} did not happen`)))
  );

/** The wait's result, once it returns. */
const settled = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  within(Fiber.join(fiber), "directorate_wait returning");

/** The wait observing the review: its first look at the seal. */
const observing = (shown: Queue.Queue<Seal>) =>
  within(Queue.take(shown), "observing the review");

const ends = (session: typeof A) => (s: Seal) =>
  finished(
    s,
    session,
    "completed",
    DateTime.add(T0, { minutes: 1 }),
    "execution"
  );

const run = <A, E>(
  body: Effect.Effect<A, E, Layer.Success<ReturnType<typeof services>>>
) =>
  runPromise(
    Effect.gen(function* isolatedWait() {
      const paths = yield* Path.Path;
      const state = yield* makeScratchDir("directorate-wait-");

      return yield* body.pipe(
        Effect.provide([
          services(state, paths.join(state, "directorate.json")),
          TestClock.layer(),
        ])
      );
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeFileSystem.layer, NodePath.layer])
    )
  );

test("directorate_wait wakes on a committed run ending, with the clock standing still and no store polling", () =>
  run(
    Effect.gen(function* runEnds() {
      const { commit, counts, shown, wait } = yield* setup();
      const fiber = yield* wait;

      yield* observing(shown);

      // Minutes pass with nothing committed: the wait neither returns nor reads the store.
      const loads = counts.load;
      yield* TestClock.adjust("3 minutes");
      yield* Effect.yieldNow;

      assert.equal(fiber.pollUnsafe(), undefined);
      assert.equal(counts.load, loads);

      yield* commit(ends(A));

      const out = yield* settled(fiber);

      assert.match(
        out,
        /directorate_auditor completed \(ses_wait-a\): recorded nothing/u
      );
      assert.match(
        out,
        /Still running \(1\): directorate_auditor \(ses_wait-b\)\./u
      );
    })
  ));

test("directorate_wait wakes when the budget phase moves on, on the test clock", () =>
  run(
    Effect.gen(function* phaseMoves() {
      const { shown, wait } = yield* setup();
      const fiber = yield* wait;

      yield* observing(shown);
      yield* TestClock.adjust("3 minutes");
      yield* Effect.yieldNow;

      assert.equal(fiber.pollUnsafe(), undefined);

      // Minute 5: drain.
      yield* TestClock.adjust("1 minute");

      const out = yield* settled(fiber);

      assert.match(
        out,
        /The budget moved to drain; follow the budget line below\./u
      );
      assert.match(out, /Still running \(2\)/u);
    })
  ));

test("directorate_wait returns the Directive once the review is reported", () =>
  run(
    Effect.gen(function* reported() {
      const { id, notify, shown, store, wait } = yield* setup();
      const fiber = yield* wait;

      yield* observing(shown);

      const seal = yield* store.load(id);
      yield* (yield* RecordCommit).commit(id, {
        out: undefined,
        report: "the Directive",
        seal: seal.withProtocol({ reportedAt: yield* DateTime.now }),
      });
      yield* notify;

      assert.equal(
        yield* settled(fiber),
        JSON.stringify({
          content:
            "This review has a filed Directive. Output it verbatim:\n\nthe Directive",
        })
      );
    })
  ));

test("a change committed between directorate_wait's read and its observing is not missed", () =>
  run(
    Effect.gen(function* raced() {
      const { wait } = yield* setup((commit) => commit(ends(A)));
      const fiber = yield* wait;

      const out = yield* settled(fiber);

      assert.match(
        out,
        /directorate_auditor completed \(ses_wait-a\): recorded nothing/u
      );
      assert.match(out, /Still running \(1\)/u);
    })
  ));

test("directorate_wait observes a withdrawn launch without treating it as a finish", () =>
  run(
    Effect.gen(function* withdrawn() {
      const launch = new Dispatch({
        ...running("call-withdrawn", A),
        session: undefined,
        status: "launching",
      });

      const { commit, shown, wait } = yield* setup(() => Effect.void, [launch]);
      const fiber = yield* wait;
      assert.equal((yield* observing(shown)).children[0]?.call, launch.call);

      yield* commit(
        (seal) =>
          returned(seal, launch.call, undefined, "failed", T0, true).seal
      );
      assert.deepEqual((yield* observing(shown)).children, []);
      yield* TestClock.adjust("1 minute");
      assert.equal(
        fiber.pollUnsafe(),
        undefined,
        "withdrawal did not wake the wait"
      );

      yield* TestClock.adjust("3 minutes");
      assert.match(yield* settled(fiber), /The budget moved to drain/u);
    })
  ));
