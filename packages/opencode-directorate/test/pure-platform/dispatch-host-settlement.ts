import { describe, test } from "bun:test";
// Which host record settles which run: the host's record of a session's last execution, and the committed seal after
// the ends a look at the host read. directorate_wait and directorate_report apply these through the Review door
// (test/dispatch-services/dispatch-reconcile.test.ts).
import assert from "node:assert/strict";

import type { Session } from "@opencode/schema/session";
import { DateTime, Option } from "effect";

import { Dispatch } from "../../src/dispatch/run.ts";
import { settledFromHostEnds } from "../../src/dispatch/settlement.ts";
import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import type { CallId } from "../../src/platform/host-id.ts";
import {
  HostExecutionEnd,
  hostExecutionEnd,
} from "../../src/platform/host/records.ts";
import { bareSeal } from "../fixtures.ts";

const T0 = DateTime.makeUnsafe("2026-03-03T09:00:00.000Z");
const LEAD = SessionIdSchema.make("ses_lead");
const A = SessionIdSchema.make("ses_a");
const B = SessionIdSchema.make("ses_b");

const at = (seconds: number) => DateTime.add(T0, { seconds });

/** The host's record of a session: its last execution started `busy` and ended `idle` seconds after T0. */
const record = (
  o: Partial<Pick<Session.Info, "outcome" | "parentID">> & {
    busy?: number;
    idle?: number;
  }
): Pick<Session.Info, "outcome" | "parentID" | "time"> => {
  const outcomeFields = o.outcome ? { outcome: o.outcome } : {};
  const parentIDFields = o.parentID ? { parentID: o.parentID } : {};
  const busyFields = o.busy === undefined ? {} : { busy: at(o.busy) };
  const idleFields = o.idle === undefined ? {} : { idle: at(o.idle) };

  return {
    ...outcomeFields,
    ...parentIDFields,
    time: {
      created: T0,
      updated: T0,
      ...busyFields,
      ...idleFields,
    },
  };
};

describe("hostExecutionEnd", () => {
  test("an execution that ended after it started", () => {
    assert.deepEqual(
      hostExecutionEnd(
        record({ busy: 1, idle: 2, outcome: "succeeded", parentID: LEAD })
      ),
      Option.some(
        HostExecutionEnd.make({
          endedAt: at(2),
          outcome: "succeeded",
          parent: LEAD,
          startedAt: at(1),
        })
      )
    );
  });

  test("a failed execution", () => {
    assert.deepEqual(
      hostExecutionEnd(
        record({ busy: 1, idle: 2, outcome: "failed", parentID: LEAD })
      ),
      Option.some(
        HostExecutionEnd.make({
          endedAt: at(2),
          outcome: "failed",
          parent: LEAD,
          startedAt: at(1),
        })
      )
    );
  });

  test("a session with no parent", () => {
    assert.deepEqual(
      hostExecutionEnd(record({ busy: 1, idle: 2, outcome: "succeeded" })),
      Option.some(
        HostExecutionEnd.make({
          endedAt: at(2),
          outcome: "succeeded",
          parent: undefined,
          startedAt: at(1),
        })
      )
    );
  });

  test("an interrupted execution, which may resume after a restart", () => {
    assert.deepEqual(
      hostExecutionEnd(
        record({ busy: 1, idle: 2, outcome: "interrupted", parentID: LEAD })
      ),
      Option.none()
    );
  });

  test("[case:host-end-same-millisecond] an end in the millisecond of the last start", () => {
    assert.deepEqual(
      hostExecutionEnd(
        record({ busy: 2, idle: 2, outcome: "succeeded", parentID: LEAD })
      ),
      Option.none(),
      "[assert:same-millisecond-is-no-end] a start may share the previous end's millisecond"
    );
  });

  test("an execution still running, whose idle is the previous end", () => {
    assert.deepEqual(
      hostExecutionEnd(
        record({ busy: 3, idle: 2, outcome: "succeeded", parentID: LEAD })
      ),
      Option.none()
    );
  });

  test("a session that never ran", () => {
    assert.deepEqual(
      hostExecutionEnd(record({ parentID: LEAD })),
      Option.none()
    );
  });
});

const run = (call: string, session = A, o: Partial<Dispatch> = {}) =>
  new Dispatch({
    agent: "directorate_auditor",
    call: CallIdSchema.make(call),
    prompt: "question: q",
    session,
    startedAt: T0,
    status: "running",
    ...o,
  });

/** The host's end of an execution that started `busy` and ended `idle` seconds after T0 under `parent`. */
const ended = (
  o: {
    busy?: number;
    idle?: number;
    failed?: boolean;
    parent?: typeof LEAD;
  } = {}
) =>
  HostExecutionEnd.make({
    endedAt: at(o.idle ?? 2),
    outcome: o.failed === true ? "failed" : "succeeded",
    parent: o.parent ?? LEAD,
    startedAt: at(o.busy ?? 1),
  });

const ends = (...entries: (readonly [string, HostExecutionEnd])[]) =>
  new Map<CallId, HostExecutionEnd>(
    entries.map(([call, end]) => [CallIdSchema.make(call), end])
  );

const sealOf = (...children: Dispatch[]) =>
  bareSeal({ children, ownerSession: LEAD });

const unchanged = { seal: undefined, settled: [] };

describe("settledFromHostEnds", () => {
  test("a fresh run the host ended", () => {
    const seal = sealOf(run("c1"), run("c2", B));
    const done = run("c1", A, { endedAt: at(2), status: "completed" });

    assert.deepEqual(settledFromHostEnds(seal, ends(["c1", ended()])), {
      seal: seal.withDispatches([done, run("c2", B)]),
      settled: [done],
    });
  });

  test("a fresh run the host failed", () => {
    const seal = sealOf(run("c1"));
    const failed = run("c1", A, { endedAt: at(2), status: "failed" });

    assert.deepEqual(
      settledFromHostEnds(seal, ends(["c1", ended({ failed: true })])),
      { seal: seal.withDispatches([failed]), settled: [failed] }
    );
  });

  test("two fresh runs ended in one look, settled in launch order", () => {
    const seal = sealOf(run("c1"), run("c2", B));
    const first = run("c1", A, { endedAt: at(2), status: "completed" });
    const second = run("c2", B, { endedAt: at(3), status: "failed" });

    assert.deepEqual(
      settledFromHostEnds(
        seal,
        ends(["c2", ended({ failed: true, idle: 3 })], ["c1", ended()])
      ),
      { seal: seal.withDispatches([first, second]), settled: [first, second] }
    );
  });

  test("[case:host-settles-follow-up] a delivered follow-up", () => {
    const seal = sealOf(
      run("c1", A, {
        followUp: { delivered: true, inbox: MessageIdSchema.make("msg_d") },
      })
    );

    assert.deepEqual(
      settledFromHostEnds(seal, ends(["c1", ended()])),
      unchanged,
      "[assert:follow-up-settles-from-its-own-events] a continuation settles only from its own events"
    );
  });

  test("a queued follow-up", () => {
    const seal = sealOf(
      run("c1", A, { followUp: { inbox: MessageIdSchema.make("msg_q") } })
    );

    assert.deepEqual(
      settledFromHostEnds(seal, ends(["c1", ended()])),
      unchanged
    );
  });

  test("[case:host-settles-shared-session] a run whose session an earlier run used", () => {
    const seal = sealOf(
      run("c0", A, { endedAt: at(0.5), status: "completed" }),
      run("c1")
    );

    assert.deepEqual(
      settledFromHostEnds(seal, ends(["c1", ended()])),
      unchanged,
      "[assert:shared-session-settles-from-its-own-events] a reused session settles only from its own events"
    );
  });

  test("[case:host-settles-foreign-parent] an execution under another session", () => {
    const seal = sealOf(run("c1"));

    assert.deepEqual(
      settledFromHostEnds(
        seal,
        ends(["c1", ended({ parent: SessionIdSchema.make("ses_else") })])
      ),
      unchanged,
      "[assert:foreign-execution-is-not-its-run] only a child of the review's owner settles its run"
    );
  });

  test("an execution that started before the run", () => {
    const seal = sealOf(run("c1", A, { startedAt: at(1.5) }));

    assert.deepEqual(
      settledFromHostEnds(seal, ends(["c1", ended()])),
      unchanged
    );
  });

  test("an execution that started in the run's millisecond", () => {
    const seal = sealOf(run("c1", A, { startedAt: at(1) }));

    const done = run("c1", A, {
      endedAt: at(2),
      startedAt: at(1),
      status: "completed",
    });

    assert.deepEqual(settledFromHostEnds(seal, ends(["c1", ended()])), {
      seal: seal.withDispatches([done]),
      settled: [done],
    });
  });

  test("a run that ended since the host was read", () => {
    const seal = sealOf(run("c1", A, { endedAt: at(1), status: "completed" }));

    assert.deepEqual(
      settledFromHostEnds(seal, ends(["c1", ended()])),
      unchanged
    );
  });

  test("a run the seal no longer has", () => {
    assert.deepEqual(
      settledFromHostEnds(sealOf(run("c1")), ends(["gone", ended()])),
      unchanged
    );
  });

  test("no ends", () => {
    assert.deepEqual(settledFromHostEnds(sealOf(run("c1")), ends()), unchanged);
  });
});
