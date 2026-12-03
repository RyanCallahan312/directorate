// A review brought up again (by a boot, a handover, or a reload) settles the runs a missed event left outstanding from
// the host's record at once, not at its watch 30 seconds later; one brought up only to serve a read asks nothing of the
// host.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { DateTime, Effect, FileSystem, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";

import { Ledger } from "../../src/feature/ledger/entry.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { reviewClaim, WriterCarryover } from "../../src/platform/platform.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { openReview, ReviewObservation } from "../../src/seal/seal.ts";
import {
  finish,
  loadPlugin,
  makeHost,
  newSession,
  now,
  start,
} from "../dispatch-property-support.ts";
import type { FakeHost } from "../dispatch-property-support.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const STARTED = DateTime.toEpochMillis(
  DateTime.makeUnsafe("2026-10-10T10:00:00.000Z")
);

const LEAD = SessionIdSchema.make("ses_rehydrate-lead");
const CHILD = SessionIdSchema.make("ses_rehydrate-child");
const SEAL = SealIdSchema.make("directorate-20261010100000-4e4d7a");

/** The run c1 as the seal stores it now. */
const statusOf = (seal: {
  readonly children: readonly {
    readonly call: string;
    readonly status: string;
  }[];
}) => seal.children.find((run) => run.call === "c1")?.status;

/**
 * A review whose Liaison launched an Auditor that the host then ran and settled while no plugin instance heard: the run
 * is saved `running`, the host's record says the turn succeeded. The instance that saw it launch is closed.
 */
const missedEnding = Effect.gen(function* missedEnding() {
  yield* TestClock.setTime(STARTED);
  const fs = yield* FileSystem.FileSystem;

  const stateDir = yield* fs.makeTempDirectoryScoped({
    prefix: "directorate-rehydrate-",
  });

  const host = yield* makeHost;
  host.sessions.set(LEAD, newSession("directorate_liaison"));
  host.sessions.set(CHILD, newSession("directorate_auditor", LEAD));

  const first = yield* loadPlugin(host, stateDir);

  yield* openReview(
    SEAL,
    Effect.succeed({
      ledger: Ledger.make({ entries: [], notes: [] }),
      out: undefined,
      seal: bareSeal({
        budgetMinutes: 60,
        createdAt: DateTime.makeUnsafe(STARTED),
        deadline: DateTime.makeUnsafe(STARTED + 60 * 60_000),
        id: SEAL,
        ownerSession: LEAD,
      }),
    })
  ).pipe(first.provide);
  yield* first.record(LEAD, SEAL);

  // The launch hook titles the child's launch; the child session is created under that title.
  const launch = {
    agent: "directorate_liaison",
    id: "c1",
    input: { agent: "directorate_auditor", description: "probe", prompt: "q" },
    sessionID: LEAD,
    tool: "subagent",
  };

  yield* host.hook("execute.before", launch);
  yield* host.emit("session.created", {
    agent: "directorate_auditor",
    parentID: LEAD,
    sessionID: CHILD,
    title: launch.input.description,
  });

  assert.equal(statusOf(yield* first.load(SEAL)), "running");

  // The host runs the child's turn and settles it; no event reaches the plugin, which reloads meanwhile.
  yield* first.close;
  const record = host.record(CHILD);
  start(record, yield* now, { at: yield* now, id: "msg_step_1", kind: "step" });
  yield* TestClock.adjust("1 second");
  finish(record, yield* now, "succeeded", "msg_turn_1");
  yield* TestClock.adjust("1 second");

  return { host, stateDir };
});

/** Waits, in real time, until `check` holds. */
const eventually = (check: Effect.Effect<boolean>) =>
  Effect.gen(function* poll() {
    for (let tries = 0; tries < 200; tries += 1) {
      if (yield* check) {
        return true;
      }

      yield* Effect.promise(() => delay(5));
    }

    return false;
  });

/** The host reads made while `body` runs (the fake records them only while asked to). */
const readsDuring = <A, E, R>(host: FakeHost, body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* reading() {
    host.reads.length = 0;
    host.state.recording = true;
    const out = yield* body;
    host.state.recording = false;

    return { out, reads: [...host.reads] };
  });

test("a review brought up again settles a run whose ending was missed from the host's record at once, with the clock standing still", () =>
  runPromise(
    Effect.gen(function* rehydrated() {
      const { host, stateDir } = yield* missedEnding;
      const next = yield* loadPlugin(host, stateDir);

      yield* next.arm;
      yield* next.adopt(SEAL);

      assert.ok(
        yield* eventually(
          next.load(SEAL).pipe(
            Effect.map((seal) => statusOf(seal) === "completed"),
            Effect.orElseSucceed(() => false)
          )
        ),
        "settled as it came up, not at its watch 30 seconds later"
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
    )
  ));

test("a review brought up only to serve an observer asks nothing of the host as it comes up", () =>
  runPromise(
    Effect.gen(function* quiet() {
      const { host, stateDir } = yield* missedEnding;
      const next = yield* loadPlugin(host, stateDir);

      yield* next.arm;

      const { out, reads } = yield* readsDuring(
        host,
        next
          .provide(
            ReviewObservation.use((observation) =>
              observation.observe(SEAL).pipe(Stream.take(1), Stream.runCollect)
            )
          )
          .pipe(Effect.tap(() => Effect.promise(() => delay(50))))
      );

      assert.equal(out.length, 1, "the observer saw the review");
      assert.deepEqual(reads, [], "no host read as it came up");
      assert.equal(statusOf(yield* next.load(SEAL)), "running");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
    )
  ));

test("quiet Review startup leaves reconciliation debt for the next eligible writer", () =>
  runPromise(
    Effect.gen(function* quietDebt() {
      const { host, stateDir } = yield* missedEnding;
      const quiet = yield* loadPlugin(host, stateDir);
      const key = reviewClaim(SEAL);

      yield* quiet.arm;
      yield* quiet.provide(
        WriterCarryover.use((carryover) => carryover.oweReconcile(key))
      );
      yield* quiet.provide(
        ReviewObservation.use((observation) =>
          observation.observe(SEAL).pipe(Stream.take(1), Stream.runDrain)
        )
      );

      const stillOwed = yield* quiet.provide(
        WriterCarryover.use((carryover) => carryover.takeReconcile(key))
      );

      assert.equal(stillOwed, true, "quiet startup did not take the owed mark");
      yield* quiet.provide(
        WriterCarryover.use((carryover) => carryover.oweReconcile(key))
      );
      yield* quiet.close;

      const eligible = yield* loadPlugin(host, stateDir);
      yield* eligible.arm;
      yield* eligible.adopt(SEAL);

      const leftOwed = yield* eligible.provide(
        WriterCarryover.use((carryover) => carryover.takeReconcile(key))
      );

      assert.equal(
        leftOwed,
        false,
        "eligible startup took the owed mark before serving"
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
    )
  ));
