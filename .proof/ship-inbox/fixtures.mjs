const E = "Enqueued";
const S = "Settled";
const O = "OwnDelivery";
const I = "inquiry";
const C = "checkpoint";
const K = "classifier";
const W = "CommitWrite";
const A = "Answer";
const P = "CheckCheckpoint";
const D = "Supersede";
const R = "Restore";
const X = "ClassifyDelivery";
const Q = "ProbeOwnInput";

// Each row owns a distinct family of *real inbox IDs*, not decorated draw IDs.
// Expected stages are asserted against entered callbacks and returned dispositions.
export const fixtures = [
  [E, "enqueue-child", [E], [W], { enKind: "child", status: "active" }],
  [
    E,
    "enqueue-user-overwrite",
    [E],
    [A],
    { cached: "child", enKind: "user", status: "waiting" },
  ],
  [
    E,
    "enqueue-other-overwrite",
    [E],
    [A],
    { cached: "user", enKind: "other", status: "active" },
  ],
  [
    E,
    "enqueue-delete-child",
    [E],
    [D],
    { deleting: true, enKind: "child", status: "waiting" },
  ],
  [E, "enqueue-paused", [E], [A], { enKind: "child", status: "paused" }],
  [
    E,
    "enqueue-foreign",
    [E],
    [A],
    { enKind: "child", foreign: true, status: "active" },
  ],
  [E, "enqueue-missing", [E], [A], { enKind: "child", missing: true }],
  [
    E,
    "pair-complete-own",
    [E, S, O],
    [A, W],
    {
      cached: "other",
      enKind: "child",
      own: true,
      pair: "complete",
      status: "complete",
    },
  ],
  [
    E,
    "pair-child-live",
    [E, S],
    [W, W],
    { enKind: "child", noInbox: true, pair: "child-live", status: "active" },
  ],
  [
    E,
    "pair-child-durable-only",
    [E, S],
    [W, W],
    {
      enKind: "child",
      noInbox: true,
      pair: "child-durable-only",
      status: "active",
    },
  ],
  [
    E,
    "pair-user-cached",
    [E, S],
    [A, W],
    { enKind: "user", noInbox: true, pair: "user-cached", status: "active" },
  ],
  [S, "fresh-own-repeated", [S, O, S], [W, A], { own: true, repeat: true }],
  [
    S,
    "paused-own-delivered",
    [S, O],
    [W],
    { cached: "child", own: true, status: "paused" },
  ],
  [
    S,
    "own-mismatched-plan",
    [S, O],
    [W],
    { cached: "user", own: true, plan: "other" },
  ],
  [S, "own-deleting", [S, O], [D], { deleting: true, own: true }],
  [S, "own-cancelled", [S], [W], { cancel: true, own: true, plan: "same" }],
  [
    S,
    "paused-own-cancelled",
    [S],
    [W],
    { cached: "other", cancel: true, own: true, status: "paused" },
  ],
  [
    S,
    "repeat-zero-delivered",
    [S],
    [A],
    { cached: "user", own: true, stamp: 0 },
  ],
  [
    S,
    "repeat-zero-cancelled",
    [S],
    [A],
    { cancel: true, deleting: true, own: true, stamp: 0 },
  ],
  [
    S,
    "settled-foreign",
    [S],
    [A],
    { cached: "child", foreign: true, own: true },
  ],
  [S, "settled-missing", [S], [A], { cached: "child", missing: true }],
  [
    S,
    "own-plan-visible",
    [S, O, C],
    [P, W],
    { check: "visible", own: true, plan: "same" },
  ],
  [
    S,
    "own-plan-compacted",
    [S, O, C],
    [P, W],
    { check: "hidden", own: true, plan: "same" },
  ],
  [
    S,
    "own-plan-check-unavailable",
    [S, O, C],
    [P, R],
    { check: "unavailable", own: true, plan: "same" },
  ],
  [
    S,
    "own-plan-delete-during-check",
    [S, O, C],
    [P, D],
    { check: "visible", lateDelete: true, own: true, plan: "same" },
  ],
  [
    S,
    "external-cache-user",
    [S],
    [W],
    { cached: "user", notice: true, status: "active" },
  ],
  [
    S,
    "external-cache-other",
    [S],
    [A],
    { cached: "other", notice: true, status: "active" },
  ],
  [
    S,
    "external-cache-child",
    [S],
    [W],
    {
      cacheUsesOtherChild: true,
      cached: "child",
      notice: true,
      status: "active",
    },
  ],
  [
    S,
    "external-notice-at-boundary",
    [S],
    [W],
    { notice: true, status: "active" },
  ],
  [
    S,
    "external-notice-stale",
    [S],
    [A],
    { notice: true, stale: true, status: "active" },
  ],
  [S, "external-notice-paused", [S], [W], { notice: true, status: "paused" }],
  [
    S,
    "external-child-cancel-clear",
    [S],
    [W],
    { cancel: true, noInbox: true, notice: true, status: "active" },
  ],
  [
    S,
    "external-child-cancel-pending",
    [S],
    [A],
    { cancel: true, notice: true },
  ],
  [S, "external-unknown-waiting", [S], [A], {}],
  [
    S,
    "external-unknown-child",
    [S, K],
    [X, W],
    { classify: "child", continuation: true },
  ],
  [
    S,
    "external-unknown-user",
    [S, K],
    [X, W],
    { classify: "user", status: "active" },
  ],
  [
    S,
    "external-unknown-missing",
    [S, K],
    [X, W],
    { classify: "missing", status: "active" },
  ],
  [
    S,
    "external-unknown-unavailable",
    [S, K],
    [X, R],
    { classify: "unavailable", status: "active" },
  ],
  [
    "Inquiry",
    "inquiry-hit-no-plan",
    [I, O],
    [Q, W],
    { cached: "child", inquiry: "hit", own: true, status: "paused" },
  ],
  [
    "Inquiry",
    "inquiry-hit-plan-visible",
    [I, O, C],
    [Q, P, W],
    { check: "visible", inquiry: "hit", own: true, plan: "same" },
  ],
  [
    "Inquiry",
    "inquiry-hit-plan-compacted",
    [I, O, C],
    [Q, P, W],
    { check: "hidden", inquiry: "hit", own: true, plan: "same" },
  ],
  [
    "Inquiry",
    "inquiry-miss",
    [I],
    [Q, "RefuseCommand"],
    { inquiry: "miss", own: true, plan: "same" },
  ],
  [
    "Inquiry",
    "inquiry-unavailable",
    [I],
    [Q, R],
    { inquiry: "unavailable", own: true, status: "paused" },
  ],
];

export const seed = 0x37_d5_4b_c1;
const idFor = (key) => `msg_${key}`;
const flag = (word, place) => Math.floor(word / place) % 2 === 1;
const places = Array.from({ length: 32 }, (_, index) => 2 ** index);
const seedPlaces = places.filter((place) => flag(seed, place));

const snapshotFor = (f, name, word, input) => {
  if (f.missing) {
    return;
  }

  const { awaiting, inboxId, notices, origin, plan, time } = input;

  const snapshot = {
    awaiting,
    lastHostFailure: "previous failure",
    location: f.foreign ? "/foreign" : "/ship",
    needsAttachments: flag(word, 16),
    status: f.status ?? "waiting",
  };

  if (!f.noInbox) {
    snapshot.inbox = { id: inboxId };

    if (f.continuation !== undefined) {
      snapshot.inbox.continuation = f.continuation;
    } else if (flag(word, 8) && name !== "external-unknown-waiting") {
      snapshot.inbox.continuation = false;
    }

    if (f.stamp !== undefined) {
      snapshot.inbox.deliveredAt = f.stamp;
    }
  }

  if (plan) {
    snapshot.origin = origin;
    snapshot.plan = plan;
  }

  if (notices) {
    snapshot.notices = notices;
  }

  if (flag(word, 32)) {
    snapshot.wokeAt = time - 5;
  }

  return snapshot;
};

const noticesFor = (f, op, word, { child, id, otherChild, spareChild }) => {
  if (f.notice) {
    return { [id]: child, msg_spare: spareChild };
  }

  if (!flag(word, 2)) {
    return;
  }

  if (op === E && !f.pair) {
    return { msg_spare: spareChild, [id]: otherChild };
  }

  return { msg_spare: spareChild };
};

const classificationRecords = (label, record, decoy, id, child) => {
  if (label === "child") {
    return [
      decoy,
      record(id, {
        metadata: { childID: child, source: "subagent" },
        type: "synthetic",
      }),
    ];
  }

  if (label === "user") {
    return [decoy, record(id, { metadata: {}, type: "user" })];
  }

  return [decoy];
};

const checkpointHistory = (
  check,
  record,
  { decoy, mark, originRecord, saved, sent, stamp, word }
) => {
  const compacted = (id) =>
    record(id, { status: "completed", type: "compaction" });

  if (check === "hidden") {
    return [decoy, compacted(stamp)];
  }

  if (flag(word, 8) && saved) {
    return [decoy, compacted(mark)];
  }

  return [originRecord, sent, compacted(stamp)];
};

// Multiplication by an odd word is bijective mod 2^32; branch choice is correlated
// independently of the ID and the skew. Event time is never the loaded time.
export const draws = (fixture, draw) => {
  const [op, name] = fixture;
  const f = fixture.at(-1);
  const product = Math.imul(draw + seed, 0x85_eb_ca_6b) + 2 ** 32;

  const word = seedPlaces.reduce(
    (total, place) => total + (flag(product, place) ? -place : place),
    product % 2 ** 32
  );

  const key = `${name}_${word.toString(16).padStart(8, "0")}`;
  const id = idFor(key);
  const inboxId = f.own ? id : idFor(`${key}_own`);
  const origin = idFor(`${key}_origin`);
  const mark = idFor(`${key}_savedCheckpoint`);
  const child = `ses_${key}_child`;
  const otherChild = `ses_${key}_other`;
  const spareChild = `ses_${key}_spare`;
  const stamp = idFor(`${key}_compaction`);
  const time = (word - 0x80_00_00_00) / 16 + 0.25;
  const now = time + 913 + (word % 32);

  const kind = (label) =>
    label === "child"
      ? { child: f.cacheUsesOtherChild ? otherChild : child }
      : label;

  const record = (messageID, fields) => ({
    id: messageID,
    time: { created: time },
    ...fields,
  });

  const shipId = "0a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

  const sent = record(inboxId, {
    metadata: { shipID: shipId, source: "directorate-ship" },
    type: "user",
  });

  const originRecord = record(origin, {
    metadata: { shipID: shipId, source: "directorate-ship" },
    type: "user",
  });

  const decoy = record(`${inboxId}_decoy`, {
    metadata: { shipID: shipId, source: "directorate-ship" },
    type: "user",
  });

  const saved = word % 4 !== 0;

  const plan = f.plan
    ? {
        id: f.plan === "same" ? inboxId : `${inboxId}_nonmatching`,
        origin,
        rendered: flag(word, 4),
        text: "continue the review",
      }
    : undefined;

  const childTime = f.stale ? time + 1 : time;

  if (plan && saved) {
    plan.checkpoint = mark;
  }

  const notices = noticesFor(f, op, word, {
    child,
    id,
    otherChild,
    spareChild,
  });

  const awaiting = {
    [child]: childTime,
    [otherChild]: time - 1,
    [spareChild]: now,
  };

  const ship = snapshotFor(f, name, word, {
    awaiting,
    inboxId,
    notices,
    origin,
    plan,
    time,
  });

  const checkpoint = f.check && {
    hidden: f.check === "hidden",
    records: checkpointHistory(f.check, record, {
      decoy,
      mark,
      originRecord,
      saved,
      sent,
      stamp,
      word,
    }),
    unavailable: f.check === "unavailable",
  };

  const classifier = f.classify && {
    kind: f.classify === "missing" ? undefined : kind(f.classify),
    records: classificationRecords(f.classify, record, decoy, id, child),
    unavailable: f.classify === "unavailable",
  };

  const kinds = {
    msg_unrelated: flag(word, 1) ? "other" : { child: spareChild },
  };

  if (f.cached) {
    kinds[id] = kind(f.cached);
  }

  return {
    checkpoint,
    classifier,
    deleting: f.deleting,
    event:
      op === E
        ? { id, kind: kind(f.enKind) }
        : { at: time, delivered: !f.cancel, id },
    inquiryHit: f.inquiry === "hit",
    kinds,
    lateDelete: f.lateDelete,
    now,
    owned: !f.missing && !f.foreign,
    pair: f.pair && {
      child,
      readAt: now + 19,
      settlement: { at: time, delivered: true, id },
      type: f.pair,
    },
    records:
      f.inquiry === "hit" ? [originRecord, decoy, sent] : [originRecord, decoy],
    repeat: f.repeat && { at: time + 31, delivered: flag(word, 8), id },
    session: f.inquiry
      ? { elsewhere: false, fromAgent: flag(word, 64) }
      : undefined,
    ship,
    unavailable: f.inquiry === "unavailable",
  };
};
