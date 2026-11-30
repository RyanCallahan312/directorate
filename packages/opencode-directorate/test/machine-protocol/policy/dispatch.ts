import assert from "node:assert/strict";
import { test } from "node:test";

import { SessionMessage } from "@opencode/schema/session-message";
import { Schema } from "effect";

import {
  Dispatch,
  followUpPrompt,
  launchTitle,
} from "../../../src/feature/dispatch/lifecycle.ts";
import {
  claimed,
  enqueued,
  finished,
  inboxSettled,
  launched,
  reconciled,
  resumed,
  returned,
} from "../../../src/feature/dispatch/settlement.ts";
import type { Reread } from "../../../src/feature/dispatch/settlement.ts";
import type { Seal } from "../../../src/seal/record.ts";
import { bareSeal } from "../../fixtures.ts";
import { at, call, message, session, validSeal } from "./fixtures.ts";

const child = session(1);
const foreign = session(2);
const start = at(0);
const end = at(2);

const run = Dispatch.make({
  agent: "directorate_auditor",
  call: call(1),
  description: "shared title",
  prompt: "question: q",
  startedAt: start,
  status: "launching",
});

const running = Dispatch.make({ ...run, session: child, status: "running" });

const completed = Dispatch.make({
  ...running,
  endedAt: end,
  status: "completed",
});

const failed = Dispatch.make({ ...completed, status: "failed" });

const only = (dispatch: Dispatch) => bareSeal({ children: [dispatch] });
const encodeDispatch = Schema.encodeSync(Dispatch);

const storedDispatch = (dispatch: Dispatch) =>
  JSON.stringify(encodeDispatch(dispatch));

const observation = {
  busy: start,
  ended: true,
  idle: end,
  last: message(10),
};

test("D1: launch and claim require exact correlation and only one child takes the session", () => {
  const neighbor = Dispatch.make({ ...run, call: call(2) });
  const first = launched(bareSeal({}), run);
  assert.ok(first);
  const unlinked = launched(first, neighbor);
  assert.ok(unlinked);

  assert.equal(
    claimed(unlinked, child, run.agent, run.description),
    undefined,
    "D1 missing correlation has no revision"
  );
  assert.equal(
    claimed(unlinked, child, "directorate_seat", launchTitle(run)),
    undefined,
    "D1 mismatched agent has no revision"
  );
  const linked = claimed(unlinked, child, run.agent, launchTitle(run));
  assert.ok(linked);
  assert.deepEqual(
    linked.children,
    [running, neighbor],
    "D1 claim links just the matching run, preserving child order"
  );
  assert.equal(
    claimed(linked, child, run.agent, launchTitle(neighbor)),
    undefined,
    "D1 held child is not claimed again"
  );
  assert.equal(
    launched(linked, completed),
    undefined,
    "D1 a completed launch is not appended"
  );
  validSeal(linked);
});

test("D3: errored return withdraws a launch but fails a running child", () => {
  const queued = only(run);
  const launchedChild = only(running);
  assert.deepEqual(
    returned(queued, run.call, undefined, "failed", end, true).seal?.children,
    [],
    "D3 rejected launch withdraws"
  );
  assert.deepEqual(
    returned(launchedChild, call(2), child, "failed", end, true),
    { child: undefined, seal: undefined },
    "D3 unrelated call has no revision"
  );

  const revision = returned(
    launchedChild,
    run.call,
    child,
    "failed",
    end,
    true
  );

  assert.equal(
    revision.child,
    child,
    "D3 errored running return keeps the child"
  );
  assert.ok(revision.seal);
  assert.deepEqual(
    revision.seal.children,
    [failed],
    "D3 errored running return records failure rather than withdrawing"
  );
  validSeal(revision.seal);
});

test("D3: records cannot rewrite a completed run; terminal return and resume preserve status rules", () => {
  const sealed = only(completed);
  const failedLater = at(3);
  assert.deepEqual(
    returned(sealed, run.call, child, "running", failedLater, false),
    { child, seal: undefined },
    "D3 same-session running return keeps completion"
  );

  const swapped = returned(
    sealed,
    run.call,
    foreign,
    "running",
    failedLater,
    false
  ).seal;

  assert.ok(swapped);
  assert.deepEqual(
    swapped.children.map(storedDispatch),
    [storedDispatch(Dispatch.make({ ...running, session: foreign }))],
    "D3 changed child uses the new running result"
  );
  assert.equal(
    finished(sealed, child, "failed", failedLater, "record", {
      again: observation,
      orphaned: false,
      read: observation,
    }),
    undefined,
    "D3 record failure cannot rewrite completion"
  );
  const live = finished(sealed, child, "failed", failedLater, "execution");
  assert.ok(live);
  assert.deepEqual(
    live.children,
    [Dispatch.make({ ...failed, endedAt: failedLater })],
    "D3 a late live failure uses the event time"
  );

  const lateReturn = returned(
    sealed,
    run.call,
    child,
    "failed",
    failedLater,
    false
  ).seal;

  assert.ok(lateReturn);
  assert.deepEqual(
    lateReturn.children,
    [failed],
    "D3 a same-session failing return preserves the recorded end"
  );
  assert.equal(
    resumed(lateReturn, child),
    undefined,
    "D3 failed run does not resume"
  );

  const later = Dispatch.make({ ...completed, call: call(2) });

  const resumedLatest = resumed(
    bareSeal({ children: [completed, later] }),
    child
  );

  assert.ok(resumedLatest);
  assert.deepEqual(
    resumedLatest.children.map(storedDispatch),
    [
      storedDispatch(completed),
      storedDispatch(Dispatch.make({ ...running, call: later.call })),
    ],
    "D3 only latest completed child resumes and clears its end"
  );

  for (const revision of [swapped, live, lateReturn, resumedLatest]) {
    validSeal(revision);
  }
});

test("D4: recovery requires a credible unchanged reread", () => {
  const withoutEnd = { busy: start, ended: false, last: message(9) };

  const rows = [
    [
      "D4 matching terminal reread settles",
      { again: observation, orphaned: false, read: observation },
      "completed",
    ],
    [
      "D4 matching orphan without terminal settles",
      { again: withoutEnd, orphaned: true, read: withoutEnd },
      "failed",
    ],
    [
      "D4 no terminal or orphan has no revision",
      { again: withoutEnd, orphaned: false, read: withoutEnd },
      undefined,
    ],
    [
      "D4 missing reread has no revision",
      { orphaned: true, read: withoutEnd },
      undefined,
    ],
    [
      "D4 same times are insufficient when last message changes",
      {
        again: { ...observation, last: message(11) },
        orphaned: false,
        read: observation,
      },
      undefined,
    ],
    [
      "D4 changed busy has no revision",
      {
        again: { ...observation, busy: at(1) },
        orphaned: false,
        read: observation,
      },
      undefined,
    ],
    [
      "D4 changed idle has no revision",
      {
        again: { ...observation, idle: at(3) },
        orphaned: false,
        read: observation,
      },
      undefined,
    ],
  ] as const satisfies readonly (readonly [
    string,
    Reread,
    "completed" | "failed" | undefined,
  ])[];

  for (const [name, seen, settles] of rows) {
    const next = reconciled(
      only(running),
      child,
      [],
      seen.orphaned ? "failed" : "completed",
      end,
      seen
    );

    if (settles) {
      assert.ok(next, name);
      assert.deepEqual(
        next.children,
        [settles === "completed" ? completed : failed],
        name
      );
      validSeal(next);
    } else {
      assert.equal(next, undefined, name);
    }
  }
});

const follow = Dispatch.make({ ...run, followUp: {}, session: child });
const inbox = message(1);
const second = message(2);
const third = message(3);

test("D2: exact prompt and inbox evidence reaches running and cancellation is only pre-delivery", () => {
  const seal = only(follow);
  assert.equal(
    enqueued(seal, child, inbox, follow.prompt),
    undefined,
    "D2 unmarked prompt has no revision"
  );
  const queued = enqueued(seal, child, inbox, followUpPrompt(follow));
  assert.ok(queued);
  assert.equal(
    inboxSettled(queued, child, second, true, end),
    undefined,
    "D2 wrong inbox has no revision"
  );
  assert.equal(
    inboxSettled(queued, foreign, inbox, true, end),
    undefined,
    "D2 wrong session has no revision"
  );
  const delivered = inboxSettled(queued, child, inbox, true, end);
  assert.ok(delivered);
  assert.deepEqual(
    delivered.children,
    [
      Dispatch.make({
        ...running,
        followUp: { delivered: true, inbox },
      }),
    ],
    "D2 exact delivery marks the run running"
  );
  const cancelled = inboxSettled(queued, child, inbox, false, end);
  assert.ok(cancelled);
  assert.deepEqual(
    cancelled.children,
    [
      Dispatch.make({
        ...failed,
        followUp: { inbox },
      }),
    ],
    "D2 pre-delivery cancellation fails the queued run"
  );
  assert.equal(
    inboxSettled(delivered, child, inbox, false, end),
    undefined,
    "D2 late cancellation has no revision"
  );

  for (const revision of [queued, delivered, cancelled]) {
    validSeal(revision);
  }
});

test("D2: execution settles multiple delivered follow-ups but not queued, foreign or future runs", () => {
  const delivered = Dispatch.make({
    ...running,
    followUp: { delivered: true, inbox },
  });

  const next = Dispatch.make({
    ...delivered,
    call: call(2),
    followUp: { delivered: true, inbox: second },
  });

  const queued = Dispatch.make({
    ...follow,
    call: call(3),
    followUp: { inbox: third },
  });

  const other = Dispatch.make({
    ...delivered,
    call: call(4),
    session: foreign,
  });

  const future = Dispatch.make({ ...running, call: call(5), startedAt: at(3) });
  const exact = Dispatch.make({ ...running, call: call(6), startedAt: end });
  const runs = [delivered, next, queued, other, future];

  assert.equal(
    finished(
      bareSeal({ children: [delivered, next, queued, other] }),
      child,
      "completed",
      end,
      "idle"
    ),
    undefined,
    "D2 idle is not follow-up execution evidence"
  );

  const done = finished(
    bareSeal({ children: [...runs, exact] }),
    child,
    "completed",
    end,
    "execution"
  );

  assert.ok(done);
  assert.deepEqual(
    done.children.slice(0, 2),
    [
      Dispatch.make({ ...delivered, endedAt: end, status: "completed" }),
      Dispatch.make({ ...next, endedAt: end, status: "completed" }),
    ],
    "D2 all delivered follow-ups settle"
  );
  assert.deepEqual(
    done.children.slice(2, 5).map(storedDispatch),
    [queued, other, future].map(storedDispatch),
    "D2 execution leaves queued, foreign and later runs untouched"
  );
  assert.deepEqual(
    done.children[5],
    Dispatch.make({ ...exact, endedAt: end, status: "completed" }),
    "D2 an ordinary run is eligible at its exact start"
  );
  validSeal(done);
});

const user = (id: typeof inbox, text: string, offset: number) =>
  SessionMessage.User.make({
    id,
    text,
    time: { created: at(offset) },
    type: "user",
  });

const turn = (
  id: typeof inbox,
  outcome: SessionMessage.Idle["outcome"],
  offset: number
) =>
  SessionMessage.Idle.make({
    id,
    outcome,
    time: { created: at(offset) },
    type: "idle",
  });

const reconcileHistory = (
  seal: Seal,
  messages: readonly SessionMessage.Info[],
  orphaned = false
) => {
  const last = messages.at(-1);
  const ended = last?.type === "idle";

  const read = {
    busy: start,
    ended,
    idle: ended ? last.time.created : undefined,
    last: last?.id,
  };

  return reconciled(
    seal,
    child,
    messages,
    orphaned ? "failed" : "completed",
    at(4),
    {
      again: read,
      orphaned,
      read,
    }
  );
};

test("D4: promoted follow-up needs exact inbox ID or exact prompt at or after start", () => {
  const queued = only(Dispatch.make({ ...follow, followUp: { inbox } }));
  const unqueued = only(follow);
  const ended = turn(message(11), "succeeded", 4);
  const text = followUpPrompt(follow);

  const rows = [
    [
      queued,
      user(second, text, 0),
      "D4 queued follow-up cannot fall back to text",
    ],
    [
      unqueued,
      user(inbox, follow.prompt, 0),
      "D4 unqueued follow-up needs the exact marked prompt",
    ],
    [
      unqueued,
      user(inbox, text, -1),
      "D4 promoted text before start has no revision",
    ],
  ] as const;

  for (const [seal, item, name] of rows) {
    assert.equal(reconcileHistory(seal, [item, ended]), undefined, name);
  }

  const input = user(inbox, text, 0);
  const delivered = reconcileHistory(unqueued, [input], true);
  assert.ok(delivered);
  assert.deepEqual(
    delivered.children,
    [
      Dispatch.make({
        ...running,
        followUp: { delivered: true, inbox },
      }),
    ],
    "D4 promotion without its own turn stays running"
  );
  const firstTurn = turn(message(10), "failed", 2);
  const exactInbox = user(inbox, "not the original text", 1);
  const endedRun = reconcileHistory(queued, [exactInbox, firstTurn, ended]);
  assert.ok(endedRun);
  assert.deepEqual(
    endedRun.children,
    [
      Dispatch.make({
        ...failed,
        followUp: { delivered: true, inbox },
      }),
    ],
    "D4 exact inbox uses its first later turn, not the last session outcome"
  );
  validSeal(delivered);
  validSeal(endedRun);
});
