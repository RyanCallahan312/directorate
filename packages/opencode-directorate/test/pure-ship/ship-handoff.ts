// The handoff's reconciliation, decided from evidence alone: a sweep makes up for this instance's own missed callbacks
// only once a turn has settled long enough for them to have come, and never resends an admission it cannot confirm.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Option } from "effect";

import {
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { ShipIdSchema } from "../../src/workflow/review/ship-link.ts";
import {
  admission,
  assessReconciliation,
  drove,
  noticeSettled,
  ReconcileDecisionSchema,
  refusedWith,
  relinked,
  relocated,
  requestFor,
  sameShip,
  unclassified,
  unsentWith,
  withRendered,
  yieldsTo,
} from "../../src/workflow/ship/handoff.ts";
import { BootIdSchema } from "../../src/workflow/ship/run.ts";
import { FixStep, paused, ShipState } from "../../src/workflow/ship/state.ts";

const SEAL = SealIdSchema.make("directorate-20260101000000-aaaaaa");

const NOW = EpochMillis.make(1_000_000);
const CURRENT_BOOT = BootIdSchema.make("boot-1");
const PRIOR_BOOT = BootIdSchema.make("boot-2");
const absent = undefined;

const active = ShipState.make({
  boot: CURRENT_BOOT,
  chain: [SEAL],
  id: ShipIdSchema.make("8e651aab-1f61-43d4-8a2d-9890bdb86d2b"),
  inbox: {
    deliveredAt: EpochMillis.make(5),
    id: MessageIdSchema.make("msg_input"),
  },
  location: "/repo",
  origin: MessageIdSchema.make("msg_input"),
  pid: 42,
  reason: "Fixing round 1.",
  request: "--scope branch",
  reviewsAtResume: 0,
  rounds: 1,
  startedAt: EpochMillis.make(1),
  status: "active",
  step: FixStep.make({ seal: SEAL }),
});

/** What a sweep by the instance in `boot` does next, once the host's session went idle at `settledAt`. */
const swept = (boot: string, settledAt: number, ship = active) =>
  assessReconciliation(
    ship,
    BootIdSchema.make(boot),
    { idle: true, relocated: false, settledAt: EpochMillis.make(settledAt) },
    NOW
  );

const { ConfirmAdmission, ProveTurn, Relocate, Wait } =
  ReconcileDecisionSchema.cases;

test("a sweep leaves a turn that only just settled to the instance's own callbacks, then reads the history", () => {
  assert.deepEqual(swept("boot-1", NOW - 2000), Wait.make({}));
  assert.deepEqual(swept("boot-1", NOW - 20_000), ProveTurn.make({}));
});

test("a prior instance's ship is reconciled at once: no callback of its own is on its way", () => {
  assert.deepEqual(swept("boot-2", NOW - 2000), ProveTurn.make({}));
});

test("a sweep waits on a running turn, pauses a moved session, and confirms an uncertain admission instead of resending it", () => {
  assert.deepEqual(
    assessReconciliation(
      active,
      PRIOR_BOOT,
      { idle: false, relocated: false },
      NOW
    ),
    Wait.make({})
  );
  assert.deepEqual(
    assessReconciliation(
      active,
      CURRENT_BOOT,
      { idle: false, relocated: true },
      NOW
    ),
    Relocate.make({ write: paused(active, relocated) })
  );
  assert.deepEqual(
    swept(
      "boot-2",
      NOW - 20_000,
      ShipState.make({ ...active, admitting: true })
    ),
    ConfirmAdmission.make({})
  );
});

test("reconciliation allows local callbacks until, but not at, the exact grace boundary", () => {
  assert.deepEqual(
    swept("boot-1", NOW - 9999.75),
    Wait.make({}),
    "fractional age before the cut still waits"
  );
  assert.deepEqual(
    swept("boot-1", NOW - 10_000),
    ProveTurn.make({}),
    "the exact grace cut proceeds"
  );
  assert.deepEqual(
    swept("boot-1", NOW - 10_000.25),
    ProveTurn.make({}),
    "fractional age after the cut proceeds"
  );
  assert.deepEqual(
    assessReconciliation(
      active,
      CURRENT_BOOT,
      { idle: true, relocated: false },
      NOW
    ),
    Wait.make({}),
    "missing settlement still waits"
  );
});

test("promotion requires the exact marker and an earlier origin in a user turn", () => {
  const origin = MessageIdSchema.make("msg_origin");
  const marker = MessageIdSchema.make("msg_marker");
  const old = { id: origin, userTurn: true };
  const promoted = { id: marker, userTurn: true };

  assert.deepEqual(requestFor([old], marker, origin), {
    listed: false,
    originFirst: false,
    userTurn: false,
  });
  assert.deepEqual(requestFor([promoted, old], marker, origin), {
    listed: true,
    originFirst: false,
    userTurn: true,
  });
  assert.deepEqual(
    requestFor(
      [old, { ...promoted, userTurn: false }, promoted],
      marker,
      origin
    ),
    { listed: true, originFirst: true, userTurn: false },
    "the first exact marker supplies the role"
  );
  assert.deepEqual(requestFor([old, promoted], marker, origin), {
    listed: true,
    originFirst: true,
    userTurn: true,
  });
});

test("settled notices belong to the latest child sighting and cannot consume a queued prompt", () => {
  const child = SessionIdSchema.make("ses_child");
  const id = MessageIdSchema.make("msg_notice");
  const at = EpochMillis.make(10.5);
  const { inbox: _inbox, ...withoutInbox } = active;

  const waiting = ShipState.make({
    ...withoutInbox,
    awaiting: { [child]: at },
    notices: { [id]: child },
  });

  const pending = { id: MessageIdSchema.make("msg_pending") };
  const queued = ShipState.make({ ...waiting, inbox: pending });
  const cancellation = { at, delivered: false, id };
  assert.equal(noticeSettled(waiting, "user", cancellation), undefined);
  assert.equal(noticeSettled(queued, { child }, cancellation), undefined);
  assert.equal(
    noticeSettled(waiting, { child }, cancellation)?.reason,
    "The waiting subagent's completion message was cancelled."
  );
  assert.equal(
    noticeSettled(
      waiting,
      { child },
      { at: EpochMillis.make(10), delivered: true, id }
    ),
    undefined,
    "a settlement before the latest sighting cannot wake"
  );
  const woke = noticeSettled(waiting, { child }, { at, delivered: true, id });
  assert.ok(woke);
  assert.equal(woke.wokeAt, at);
  assert.deepEqual(woke.awaiting, {});
  assert.deepEqual(woke.notices, {});
  assert.equal(drove(woke, at), true);
  assert.equal(drove(ShipState.make({ ...woke, inbox: pending }), at), false);
});

const submission = {
  attachments: true,
  checkpoint: MessageIdSchema.make("msg_checkpoint"),
  id: MessageIdSchema.make("msg_next"),
  manual: false,
  text: "Keep the scope.\n\nFor example: `x`.",
};

test("admission stores exact automatic intent, while a manual prompt has a paused intent and no plan", () => {
  const automatic = admission(active, submission);
  assert.ok(automatic?.intent && automatic.submitted);
  assert.deepEqual(automatic.submitted.inbox, {
    continuation: true,
    id: submission.id,
  });
  assert.deepEqual(automatic.submitted.plan, {
    checkpoint: submission.checkpoint,
    id: submission.id,
    origin: active.origin,
    rendered: false,
    text: submission.text,
  });
  assert.equal(automatic.submitted.needsAttachments, true);
  assert.equal(automatic.intent.admitting, true);
  assert.equal(automatic.submitted.admitting, undefined);
  assert.equal(automatic.intent.status, "waiting");

  const manual = admission(active, {
    ...submission,
    manual: true,
    superseded: "The automatic origin was superseded.",
  });

  assert.ok(
    manual?.intent && manual.submitted,
    "only automatic admission is superseded"
  );
  assert.equal(manual.intent.admitting, undefined);
  assert.equal(manual.intent.status, "paused");
  assert.equal(manual.intent.reason, "Could not send the ship prompt.");
  assert.deepEqual(manual.intent.inbox, {
    continuation: false,
    id: submission.id,
  });
  assert.equal(manual.submitted.plan, undefined);
  assert.deepEqual(
    admission(active, { ...submission, superseded: "User took control." }),
    { paused: paused(active, "User took control.") },
    "a superseded automatic continuation cannot start admission"
  );
  assert.equal(admission(manual.intent, submission), undefined);
  const { origin: _origin, ...withoutOrigin } = active;
  assert.equal(
    admission(ShipState.make(withoutOrigin), submission)?.submitted?.plan,
    undefined
  );
});

test("handoff preserves an uncertain inbox but clears a definitely unsent one", () => {
  const admitted = admission(active, submission)?.submitted;
  assert.ok(admitted);
  assert.equal(yieldsTo(active), true);
  assert.equal(yieldsTo(admitted), true);
  const manual = admission(active, { ...submission, manual: true })?.submitted;
  assert.ok(manual);
  assert.equal(yieldsTo(manual), false);

  const uncertain = refusedWith(admitted, "host interrupted", true);
  assert.equal(uncertain.status, "paused");
  assert.deepEqual(
    uncertain.inbox,
    admitted.inbox,
    "keep the exact uncertain inbox"
  );
  assert.equal(
    uncertain.reason,
    "Could not confirm whether OpenCode queued the ship prompt: host interrupted"
  );
  assert.equal(yieldsTo(uncertain), false);
  assert.equal(refusedWith(admitted, "refused", false).inbox, undefined);
  assert.equal(unsentWith(admitted, "write failed").inbox, undefined);
  assert.equal(
    unsentWith(admitted, "write failed").reason,
    "Could not send the ship prompt: write failed"
  );
  assert.equal(
    unclassified(submission.id),
    `Could not classify delivered input ${submission.id}; Ship yielded control. Use /directorate-ship resume when ready.`
  );
});

test("stored identity ignores instance identity and only the same rendered marker survives a write", () => {
  const pending = admission(active, submission)?.submitted;
  assert.ok(pending?.plan);

  const rendered = ShipState.make({
    ...pending,
    plan: { ...pending.plan, rendered: true },
  });

  const other = ShipState.make({
    ...rendered,
    plan: {
      ...pending.plan,
      id: MessageIdSchema.make("msg_other"),
      rendered: true,
    },
  });

  assert.strictEqual(
    withRendered(pending, other),
    pending,
    "a different marker cannot replace the proposed render flag"
  );
  assert.strictEqual(withRendered(pending, absent), pending);
  assert.deepEqual(withRendered(pending, rendered), rendered);
  assert.strictEqual(withRendered(rendered, pending), rendered);
  assert.equal(sameShip(pending, ShipState.make({ ...pending })), true);
  assert.equal(sameShip(pending, rendered), false);
  assert.equal(sameShip(pending, absent), false);
  assert.equal(sameShip(absent, absent), true);
});

test("interrupted attach joins its exact stamp once and distinguishes gone, foreign, and unstamped seals", () => {
  const candidate = SealIdSchema.make("directorate-20260102000000-eeeeee");
  const exact = Option.some(active.id);
  const joined = relinked(active, candidate, exact, absent).write;
  assert.ok(joined, "the exact stamp supplies the chain write");
  assert.deepEqual(
    joined.chain,
    [SEAL, candidate],
    "the exact stamp appends the declared seal"
  );
  assert.deepEqual(relinked(joined, candidate, Option.none(), absent), {});
  assert.deepEqual(relinked(absent, candidate, exact, absent), {});

  const foreign = Option.some(
    ShipIdSchema.make("9e651aab-1f61-43d4-8a2d-9890bdb86d2b")
  );

  const complete = ShipState.make({ ...active, status: "complete" });
  const unstamped = Option.some(absent);

  for (const [stamp, why, reason] of [
    [Option.none(), "ignored", "its seal is gone."],
    [foreign, "ignored", "it names another ship."],
    [
      unstamped,
      absent,
      "The Directorate stopped before the review recorded the ship.",
    ],
    [unstamped, "", ""],
  ] as const) {
    const failure = `Review ${candidate} was sealed for this ship but did not join it: ${reason} Use /directorate-ship resume to go on.`;
    assert.deepEqual(relinked(active, candidate, stamp, why), {
      failure,
      write: paused(active, failure),
    });
    assert.deepEqual(relinked(complete, candidate, stamp, why), { failure });
  }
});
