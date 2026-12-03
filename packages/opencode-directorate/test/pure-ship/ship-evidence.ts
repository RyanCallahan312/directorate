import assert from "node:assert/strict";
import { test } from "node:test";

import { Session } from "@opencode/schema/session";
import { SessionInbox } from "@opencode/schema/session-inbox";
import { SessionMessage } from "@opencode/schema/session-message";
import { DateTime, Result } from "effect";

import { MessageIdSchema } from "../../src/platform/host-id.ts";
import { HostActivitySchema } from "../../src/platform/platform.ts";
import type { HostSessionActivity } from "../../src/platform/platform.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { ShipIdSchema } from "../../src/workflow/review/ship-link.ts";
import { describe } from "../../src/workflow/ship/command.ts";
import {
  BLOCKED,
  checkpointHidesPlan,
  checkpointID,
  compacted,
  gone,
  handoff,
  held,
  HoldSchema,
  inboxKind,
  isBusy,
  isSubagentWork,
  isUserTurn,
  messageKind,
  noProvenance,
  noticed,
  proven,
  shipMark,
  superseded,
} from "../../src/workflow/ship/evidence.ts";
import { drove, noticeSettled } from "../../src/workflow/ship/handoff.ts";
import { BootIdSchema } from "../../src/workflow/ship/run.ts";
import { FixStep, paused, ShipState } from "../../src/workflow/ship/state.ts";

const SHIP = ShipIdSchema.make("8e651aab-1f61-43d4-8a2d-9890bdb86d2b");

const ID = SessionMessage.ID.make;

const time = (at = 0) => ({ created: DateTime.makeUnsafe(at) });

/** A user input: the user's own, or Ship's when it carries a ship's mark. */
const user = (id: string, metadata?: SessionMessage.Info["metadata"], at = 0) =>
  SessionMessage.User.make({
    id: ID(id),
    text: id,
    time: time(at),
    type: "user",
    ...(metadata && { metadata }),
  });

/** A synthetic input: Ship's marker, or a finished subagent's completion notice. */
const synthetic = (
  id: string,
  metadata?: SessionMessage.Info["metadata"],
  at = 0
) =>
  SessionMessage.Synthetic.make({
    id: ID(id),
    text: id,
    time: time(at),
    type: "synthetic",
    ...(metadata && { metadata }),
  });

const notice = (id: string, child: string, at: number) =>
  synthetic(id, { childID: child, source: "subagent" }, at);

/** A turn that settled with `outcome`. */
const idle = (
  outcome: "succeeded" | "failed" | "interrupted",
  message?: string
) =>
  SessionMessage.Idle.make({
    id: SessionMessage.ID.create(),
    outcome,
    time: time(),
    type: "idle",
    ...(message && { error: { message, type: "APIError" } }),
  });

const checkpoint = (id: string) =>
  SessionMessage.CompactionCompleted.make({
    id: ID(id),
    reason: "auto",
    status: "completed",
    summary: "Summary.",
    time: time(),
    type: "compaction",
  });

const origin = user("msg_origin", shipMark(SHIP));
const marker = synthetic("msg_marker", shipMark(SHIP));

const plan = {
  id: ID("msg_marker"),
  origin: ID("msg_origin"),
  rendered: true,
  text: "Fix the findings.",
};

const fields = {
  boot: BootIdSchema.make("boot-1"),
  chain: [SealIdSchema.make("directorate-20260101000000-aaaaaa")],
  id: SHIP,
  location: "/test",
  pid: process.pid,
  reason: "Fixing round 1.",
  request: "--scope branch",
  reviewsAtResume: 0,
  rounds: 1,
  startedAt: EpochMillis.make(1),
  step: FixStep.make({
    seal: SealIdSchema.make("directorate-20260101000000-aaaaaa"),
  }),
};

test("queued and delivered classifiers require the host input type and the appropriate stamp", () => {
  const entry = {
    id: ID("msg_input"),
    sessionID: Session.ID.make("ses_ship"),
    time: time(),
  };

  const child = { childID: "ses_child", source: "subagent" };
  const validShipID = "0b6c3c1e-7c4a-4b8e-9a51-2f0d6f1e9c11";

  const rows = [
    [undefined, "user", "other", "no stamp"],
    [
      shipMark(ShipIdSchema.make(validShipID)),
      "other",
      "other",
      "another Ship's stamp",
    ],
    [
      { source: "directorate-ship" },
      "other",
      "other",
      "Ship source without an ID",
    ],
    [
      { shipID: 3, source: "directorate-ship" },
      "other",
      "other",
      "Ship source with an invalid ID",
    ],
    [{ shipID: validShipID }, "user", "other", "Ship ID without its source"],
    [child, "user", { child: "ses_child" }, "completion stamp"],
    [
      { source: "subagent" },
      "user",
      "other",
      "completion source without a child",
    ],
    [
      { ...child, childID: 3 },
      "user",
      "other",
      "completion source with an invalid child",
    ],
    [
      { childID: child.childID },
      "user",
      "other",
      "child without a completion source",
    ],
  ] as const;

  assert.deepEqual(shipMark(SHIP), {
    shipID: SHIP,
    source: "directorate-ship",
  });

  for (const [metadata, ordinaryKind, completionKind, label] of rows) {
    const payload = { ...(metadata && { metadata }), text: "input" };

    assert.deepEqual(
      inboxKind(
        SessionInbox.User.make({
          ...entry,
          delivery: "queue",
          payload,
          type: "user",
        })
      ),
      ordinaryKind,
      `queued user: ${label}`
    );
    assert.deepEqual(
      inboxKind(
        SessionInbox.Synthetic.make({
          ...entry,
          delivery: "steer",
          payload,
          type: "synthetic",
        })
      ),
      completionKind,
      `queued synthetic: ${label}`
    );
    assert.deepEqual(
      messageKind(user("msg_input", metadata)),
      ordinaryKind,
      `delivered user: ${label}`
    );
    assert.deepEqual(
      messageKind(synthetic("msg_input", metadata)),
      completionKind,
      `delivered synthetic: ${label}`
    );
  }

  assert.equal(
    inboxKind(
      SessionInbox.Compaction.make({
        ...entry,
        delivery: "queue",
        payload: {},
        type: "compaction",
      })
    ),
    "other",
    "queued compaction is not an input"
  );
  assert.equal(
    messageKind({ ...idle("succeeded"), metadata: child }),
    "other",
    "a terminal record is not an input"
  );
});

test("subagent background work and model user turns have distinct host discriminants", () => {
  assert.equal(
    isSubagentWork({ kind: "subagent", sessionID: "ses_child" }),
    true
  );
  assert.equal(
    isSubagentWork({ kind: "command", sessionID: "ses_child" }),
    false
  );
  assert.equal(isSubagentWork({ type: "subagent" }), false);
  assert.equal(isUserTurn({ role: "user" }), true);
  assert.equal(isUserTurn({ role: "assistant", type: "user" }), false);
  assert.equal(isUserTurn({ type: "user" }), false);
});

test("superseded: the origin must be this ship's, with no user input after it and its marker promoted", () => {
  assert.equal(superseded([], SHIP, ID("msg_origin")), noProvenance);
  assert.equal(superseded([origin], SHIP), noProvenance);
  assert.equal(
    superseded(
      [
        user(
          "msg_origin",
          shipMark(ShipIdSchema.make("0b6c3c1e-7c4a-4b8e-9a51-2f0d6f1e9c11"))
        ),
      ],
      SHIP,
      ID("msg_origin")
    ),
    noProvenance
  );
  assert.equal(
    superseded([origin, user("msg_user")], SHIP, ID("msg_origin")),
    handoff
  );
  assert.equal(
    superseded([origin], SHIP, ID("msg_origin"), ID("msg_marker")),
    noProvenance
  );
  assert.equal(
    superseded(
      [origin, user("msg_marker", shipMark(SHIP))],
      SHIP,
      ID("msg_origin"),
      ID("msg_marker")
    ),
    noProvenance,
    "the marker must be synthetic"
  );
  assert.equal(superseded([origin], SHIP, ID("msg_origin")), undefined);
  assert.equal(
    superseded([origin, marker], SHIP, ID("msg_origin"), ID("msg_marker")),
    undefined
  );
  assert.equal(
    superseded(
      [origin, notice("msg_notice", "ses_child", 1), marker],
      SHIP,
      ID("msg_origin"),
      ID("msg_marker")
    ),
    undefined,
    "a completion notice is not the user's"
  );
  assert.equal(
    superseded([marker, origin], SHIP, origin.id, marker.id),
    noProvenance,
    "a marker before the origin is not promotion evidence"
  );
  assert.equal(
    superseded([user("msg_user"), origin, marker], SHIP, origin.id, marker.id),
    undefined,
    "a user input before the origin cannot supersede it"
  );
  assert.equal(
    superseded(
      [user("msg_origin", { shipID: SHIP }), marker],
      SHIP,
      origin.id,
      marker.id
    ),
    noProvenance,
    "this ship's ID does not authenticate the origin without its source"
  );
});

test("checkpointHidesPlan: only a newer checkpoint that hides the marker or its origin", () => {
  assert.equal(checkpointHidesPlan([origin, marker], plan), false);
  assert.equal(
    checkpointHidesPlan([checkpoint("msg_cp"), origin, marker], plan),
    false
  );
  assert.equal(checkpointHidesPlan([checkpoint("msg_cp"), marker], plan), true);
  assert.equal(checkpointHidesPlan([checkpoint("msg_cp"), origin], plan), true);
  assert.equal(
    checkpointHidesPlan([checkpoint("msg_cp"), marker], {
      ...plan,
      checkpoint: MessageIdSchema.make("msg_cp"),
    }),
    false,
    "the plan was made after this checkpoint"
  );
});

test("only the latest completed checkpoint can hide a missing piece of the plan", () => {
  const earlier = checkpoint("msg_earlier");
  const latest = checkpoint("msg_latest");

  const runningCompaction = SessionMessage.CompactionRunning.make({
    id: ID("msg_pending"),
    reason: "auto",
    status: "running",
    summary: "",
    time: time(),
    type: "compaction",
  });

  const history = [earlier, latest, marker, runningCompaction];

  assert.equal(
    checkpointID(history),
    latest.id,
    "ignore an in-progress compaction after the last completed checkpoint"
  );
  assert.equal(
    checkpointHidesPlan(history, { ...plan, checkpoint: latest.id }),
    false,
    "the stored checkpoint is still current"
  );
  assert.equal(
    checkpointHidesPlan(history, { ...plan, checkpoint: earlier.id }),
    true,
    "a different completed checkpoint hides the absent origin"
  );
});

test("proven: a missing input waits while undelivered and fails once delivered", () => {
  const queued = ShipState.make({
    ...fields,
    inbox: { continuation: true, id: MessageIdSchema.make("msg_marker") },
    plan,
    status: "waiting",
  });

  assert.equal(proven(queued, [origin]), undefined);

  const delivered = ShipState.make({
    ...fields,
    inbox: {
      continuation: true,
      deliveredAt: EpochMillis.make(0),
      id: MessageIdSchema.make("msg_marker"),
    },
    plan,
    status: "active",
  });

  assert.deepEqual(proven(delivered, [origin]), Result.fail(noProvenance));
  assert.deepEqual(
    proven(delivered, [checkpoint("msg_cp")]),
    Result.fail(compacted)
  );
  assert.deepEqual(
    proven(delivered, [
      origin,
      { ...idle("succeeded"), id: marker.id },
      idle("succeeded"),
    ]),
    Result.fail(noProvenance),
    "a terminal record cannot substitute for the delivered input even at the exact ID"
  );
});

test("proven: no settled turn since the input proves nothing yet", () => {
  const state = ShipState.make({
    ...fields,
    inbox: {
      deliveredAt: EpochMillis.make(5),
      id: MessageIdSchema.make("msg_origin"),
    },
    origin: MessageIdSchema.make("msg_origin"),
    status: "active",
  });

  assert.equal(proven(state, [origin]), undefined);
  assert.equal(
    proven(state, [idle("succeeded"), origin, marker]),
    undefined,
    "an idle before the promoted input does not count as its terminal evidence"
  );
});

test("proven: a failed turn among later successes is reported", () => {
  const state = ShipState.make({
    ...fields,
    inbox: {
      deliveredAt: EpochMillis.make(5),
      id: MessageIdSchema.make("msg_origin"),
    },
    origin: MessageIdSchema.make("msg_origin"),
    status: "active",
  });

  const clean = proven(state, [origin, idle("succeeded")]);

  assert.ok(clean && Result.isSuccess(clean));
  assert.equal(clean.success.origin, "msg_origin");
  assert.equal(clean.success.reason, undefined);
  assert.equal(clean.success.after.length, 1);

  const messages = [
    origin,
    idle("succeeded"),
    idle("failed", "overloaded"),
    idle("succeeded"),
  ];

  const failed = proven(state, messages);

  assert.ok(failed && Result.isSuccess(failed));
  assert.equal(failed.success.reason, "The session failed: overloaded.");

  const interrupted = proven(state, [
    origin,
    idle("interrupted"),
    idle("succeeded"),
  ]);

  assert.ok(interrupted && Result.isSuccess(interrupted));
  assert.equal(interrupted.success.reason, "The session was interrupted.");

  const told = proven(state, messages, "The session failed: from the event.");

  assert.ok(told && Result.isSuccess(told));
  assert.equal(told.success.reason, "The session failed: from the event.");

  const handedOff = proven(state, [
    origin,
    user("msg_user"),
    idle("failed", "overloaded"),
  ]);

  assert.ok(handedOff && Result.isSuccess(handedOff));
  assert.equal(handedOff.success.reason, handoff, "provenance comes first");

  const inOrder = proven(state, [
    origin,
    idle("interrupted"),
    idle("failed", "later"),
    idle("succeeded"),
  ]);

  assert.ok(inOrder && Result.isSuccess(inOrder));
  assert.equal(
    inOrder.success.reason,
    "The session was interrupted.",
    "only the first non-success supplies the execution reason"
  );
});

// SAFETY: held reads only an activity's state and idle time, never its session.
const session = Object.create(null) as Session.Info;

const running = {
  activity: HostActivitySchema.cases.HostRunning.make({}),
  session,
} satisfies HostSessionActivity;

const idleSince = (at: number) =>
  ({
    activity: HostActivitySchema.cases.HostIdle.make({
      end: DateTime.makeUnsafe(at),
    }),
    session,
  }) satisfies HostSessionActivity;

test("held: a running subagent is busy; an idle one's notice gets a 30 s grace", () => {
  assert.equal(held(running, EpochMillis.make(100_000), false), "busy");
  assert.equal(held(running, EpochMillis.make(100_000), true), "busy");
  assert.equal(
    held(idleSince(100_000), EpochMillis.make(130_000), true),
    "busy"
  );
  assert.equal(
    held(idleSince(100_000), EpochMillis.make(130_001), true),
    "unnoticed"
  );
  assert.equal(
    held(idleSince(100_000), EpochMillis.make(200_000), false),
    undefined
  );
  assert.equal(
    held(idleSince(0), EpochMillis.make(-30_001.5), true),
    "busy",
    "grace uses signed elapsed time rather than absolute distance"
  );
  assert.equal(
    held(idleSince(-40_000), EpochMillis.make(-9999.5), true),
    "unnoticed",
    "a fractional millisecond beyond the inclusive grace expires it"
  );
  assert.equal(
    held(
      { activity: HostActivitySchema.cases.HostOrphaned.make({}), session },
      EpochMillis.make(200_000),
      true
    ),
    undefined,
    "an orphaned subagent neither runs nor has settled"
  );
});

test("gone: a missing Liaison blocks; another missing subagent only while unnoticed", () => {
  assert.equal(gone(true, false), "missing");
  assert.equal(gone(true, true), "missing");
  assert.equal(gone(false, true), "unnoticed");
  assert.equal(gone(false, false), undefined);
});

test("a busy hold waits, and only the three stop holds have recovery reasons", () => {
  assert.deepEqual(HoldSchema.literals, [
    "busy",
    "interrupted",
    "missing",
    "unnoticed",
  ]);
  assert.deepEqual(HoldSchema.literals.filter(isBusy), ["busy"]);
  assert.deepEqual(BLOCKED, {
    interrupted: "The Liaison was interrupted before reporting.",
    missing:
      "The review's Liaison session is no longer available. Resuming dispatches a replacement, which may restart part of the review's time budget.",
    unnoticed:
      "A waiting subagent finished, but its completion message was not delivered.",
  });
});

test("noticed: a completion notice counts only after its subagent was seen running", () => {
  const awaiting = { ses_child: EpochMillis.make(10) };

  assert.equal(
    noticed(notice("msg_n1", "ses_child", 10), awaiting),
    "ses_child"
  );
  assert.equal(noticed(notice("msg_n2", "ses_child", 9), awaiting), undefined);
  assert.equal(noticed(notice("msg_n3", "ses_other", 50), awaiting), undefined);
  assert.equal(noticed(user("msg_u1", undefined, 50), awaiting), undefined);
  assert.equal(
    noticed(synthetic("msg_s1", undefined, 50), awaiting),
    undefined
  );
  const negative = { ses_child: EpochMillis.make(-9.5) };

  assert.equal(
    noticed(notice("msg_before", "ses_child", -10), negative),
    undefined,
    "a fractional observation makes the older notice stale"
  );
  assert.equal(
    noticed(notice("msg_after", "ses_child", -9), negative),
    "ses_child"
  );
});

test("a stale child notice cannot wake or cancel, and terminal time follows the current delivery or wake", () => {
  const child = Session.ID.make("ses_child");
  const id = MessageIdSchema.make("msg_notice");
  const at = EpochMillis.make(-9.5);

  const state = ShipState.make({
    ...fields,
    awaiting: { [child]: at },
    status: "active",
  });

  const kind = messageKind(notice(id, child, -9));

  for (const delivered of [false, true]) {
    assert.equal(
      noticeSettled(state, kind, { at: EpochMillis.make(-10), delivered, id }),
      undefined,
      "a previous run's settlement cannot affect the current child"
    );
  }

  const wake = noticeSettled(state, kind, { at, delivered: true, id });

  assert.ok(wake);
  assert.deepEqual(wake.awaiting, {});
  assert.equal(wake.wokeAt, at);
  assert.equal(drove(wake, EpochMillis.make(-10)), false);
  assert.equal(
    drove(wake, at),
    true,
    "a wake at the boundary can drive the terminal outcome"
  );

  const queued = ShipState.make({ ...wake, inbox: { id: origin.id } });

  const delivered = ShipState.make({
    ...queued,
    inbox: { deliveredAt: EpochMillis.make(0), id: origin.id },
  });

  assert.equal(
    drove(queued, EpochMillis.make(0)),
    false,
    "a queued input prevents attributing the terminal to an older wake"
  );
  assert.equal(
    drove(delivered, at),
    false,
    "an old wake cannot override a newer delivery"
  );
  assert.equal(
    drove(delivered, EpochMillis.make(0)),
    true,
    "an exact zero delivery time is present"
  );
});

test("describe: a paused ship says how to recover; a queued one says to cancel its input first", () => {
  const stopped = paused(
    ShipState.make({ ...fields, status: "active" }),
    "Paused by the user."
  );

  assert.equal(
    describe(stopped),
    [
      "Directorate ship paused.",
      "Request: --scope branch",
      "Rounds this run: 1",
      "Seals: directorate-20260101000000-aaaaaa",
      "Reason: Paused by the user.",
      "Resolve the blocker, then use /directorate-ship resume, or use /directorate-ship stop to clear it.",
    ].join("\n")
  );

  const queued = ShipState.make({
    ...fields,
    chain: [],
    inbox: { id: MessageIdSchema.make("msg_queued") },
    lastHostFailure: "The session failed: overloaded.",
    request: " ",
    status: "waiting",
  });

  const text = describe(queued).split("\n");

  assert.equal(
    text[0],
    "Directorate ship waiting (queued input can still execute)."
  );
  assert.equal(text[1], "Request: (configured defaults)");
  assert.equal(text[3], "Seals: none");
  assert.equal(
    text[5],
    "Latest host outcome before delivery (not attributed to this ship): The session failed: overloaded."
  );
  assert.match(
    text[6] ?? "",
    /^Cancel the exact queued ship input msg_queued in OpenCode/u
  );
  assert.equal(text.length, 7);
});
