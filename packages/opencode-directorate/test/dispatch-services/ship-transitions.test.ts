import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";

import { createEffectActor, sendAndAwait, waitFor } from "@xstate/effect";
import { DateTime, Deferred, Effect, Equal, Option, Schema } from "effect";
import type { InputFrom, OutputFrom } from "xstate";
import { isActorValidationError } from "xstate/validation";

import { Ledger } from "../../src/feature/ledger/entry.ts";
import {
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { Region } from "../../src/seal/region.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { ShipIdSchema } from "../../src/workflow/review/ship-link.ts";
import {
  NoDecision,
  RestingShipSchema,
  restingShip,
  StartMode,
} from "../../src/workflow/ship/decision.ts";
import type { Proof } from "../../src/workflow/ship/handoff.ts";
import { JobSchema, ReconcileTrigger } from "../../src/workflow/ship/job.ts";
import type { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import {
  InvokeInputs,
  InvokeOutputs,
} from "../../src/workflow/ship/protocol.ts";
import type { Committed } from "../../src/workflow/ship/protocol.ts";
import { BootIdSchema } from "../../src/workflow/ship/run.ts";
import {
  admitted,
  admitting,
  appendSealToChain,
  awaited,
  claimed,
  clearTurnState,
  completed,
  consumed,
  delivered,
  enqueued,
  FinishStep,
  FixStep,
  hostFailed,
  isActive,
  isFinishStep,
  isPaused,
  isReviewStep,
  isShipComplete,
  isShipRunning,
  isWaiting,
  markShipWoken,
  noticeQueued,
  observed,
  paused,
  planned,
  planRendered,
  proceeding,
  queued,
  RecheckStep,
  rechecks,
  resumed,
  ReviewStep,
  rewound,
  ShipState,
  startShip,
  StepFromStored,
  stopped,
  toStored,
  traced,
  unplanned,
  unqueued,
} from "../../src/workflow/ship/state.ts";
import {
  decideShip,
  ShipDecisionSchema,
} from "../../src/workflow/ship/step.ts";
import {
  extracted,
  NoteEvidence,
  ReadEvidence,
} from "../controls/fixtures/ship-machine/nested-requirements.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

type ShipProducer = (typeof shipMachine)["_actorMap"];

type InvokeKey = keyof typeof InvokeOutputs;

type InvokeInput<K extends InvokeKey> = (typeof InvokeInputs)[K]["Type"];

type InvokeOutput<K extends InvokeKey> = (typeof InvokeOutputs)[K]["Type"];

type SameContract<A, B> = [A, B] extends [B, A] ? true : false;

interface InquiredOutput<Value> {
  input: InvokeInput<"inquired">;
  value: Option.Option<Value>;
}

// The implementation returns a union of records; the contract puts the union in the proof field.
type ProofInvoke = "attribution" | "recovery";

interface ProofOutput<K extends ProofInvoke> {
  input: InvokeInput<K>;
  value: Option.Option<{ proof: Proof; written: Committed | undefined }>;
}

// orWarn's optional fallback widens the current inquired producer's type.
type ProducerOutputMatches<K extends InvokeKey> = K extends "inquired"
  ? OutputFrom<ShipProducer[K]> extends InquiredOutput<boolean | undefined>
    ? SameContract<InvokeOutput<K>, InquiredOutput<boolean>>
    : false
  : K extends ProofInvoke
    ? OutputFrom<ShipProducer[K]> extends ProofOutput<K>
      ? SameContract<InvokeOutput<K>, ProofOutput<K>>
      : false
    : SameContract<InvokeOutput<K>, OutputFrom<ShipProducer[K]>>;

type ContractMismatches = {
  [K in InvokeKey]: SameContract<
    InvokeInput<K>,
    InputFrom<ShipProducer[K]>
  > extends true
    ? ProducerOutputMatches<K> extends true
      ? never
      : K
    : K;
}[InvokeKey];

type NoMismatches<Mismatches extends never> = Mismatches;

export type CheckedInvokeContracts = NoMismatches<ContractMismatches>;

export type CheckedInvokeCoverage = NoMismatches<
  Exclude<keyof ShipProducer, InvokeKey>
>;

const SEAL = SealIdSchema.make("directorate-20260101000000-aaaaaa");
const CHILD = SessionIdSchema.make("ses_child");
const MARKER = MessageIdSchema.make("msg_marker");

const fields = {
  admitting: true,
  awaiting: { [CHILD]: EpochMillis.make(5) },
  boot: BootIdSchema.make("boot-1"),
  chain: [SEAL],
  id: ShipIdSchema.make("8e651aab-1f61-43d4-8a2d-9890bdb86d2b"),
  inbox: { continuation: true, id: MARKER },
  lastHostFailure: "The session failed: overloaded.",
  location: "/repo",
  notices: { [MessageIdSchema.make("msg_notice")]: CHILD },
  pid: 42,
  plan: {
    id: MARKER,
    origin: MessageIdSchema.make("msg_origin"),
    rendered: false,
    text: "Fix the findings.",
  },
  reason: "Fixing round 1.",
  request: "--scope branch",
  reviewsAtResume: 0,
  rounds: 1,
  startedAt: EpochMillis.make(1),
  step: FixStep.make({ seal: SEAL }),
  wokeAt: EpochMillis.make(9),
};

const waiting = ShipState.make({ ...fields, status: "waiting" });
const active = ShipState.make({ ...fields, status: "active" });

test("resting waits for its own input and can be executing before submission", () => {
  const rest = RestingShipSchema.cases;
  const beforeSubmission = clearTurnState(active);
  const queuedInput = enqueued(beforeSubmission, { id: MARKER }, false);
  const deliveredInput = delivered(queuedInput, MARKER, EpochMillis.make(0));

  assert.deepEqual(restingShip(beforeSubmission), rest.Executing.make({}));
  assert.deepEqual(restingShip(queuedInput), rest.Waiting.make({}));
  assert.deepEqual(restingShip(deliveredInput), rest.Executing.make({}));
  assert.deepEqual(
    restingShip(paused(queuedInput, "paused")),
    rest.PausedPending.make({})
  );
});

test("Ship invoke outputs distinguish an answered failure from successful absence and a direct decision", () => {
  const job = JobSchema.make({
    inquired: false,
    kind: "internal",
    label: "reconcile",
    trigger: ReconcileTrigger.make({}),
  });

  const sessionID = SessionIdSchema.make("ses_invoke-contract");
  const repaired = Schema.is(InvokeOutputs.repaired);

  const repairInput = InvokeInputs.repaired.make({
    job,
    seal: SEAL,
    sessionID,
  });

  assert.ok(repaired({ input: repairInput, value: Option.none() }));
  assert.ok(
    repaired({ input: repairInput, value: Option.some(Option.none()) })
  );
  assert.ok(
    repaired({
      input: repairInput,
      value: Option.some(Option.some(repairInput.ship)),
    })
  );
  assert.ok(
    repaired({ input: repairInput, value: Option.some(Option.some(active.id)) })
  );
  assert.ok(
    !repaired({ input: repairInput, value: Option.some(repairInput.ship) })
  );
  assert.ok(!repaired({ input: { job, sessionID }, value: Option.none() }));

  const decided = Schema.is(InvokeOutputs.decided);

  const decisionInput = InvokeInputs.decided.make({
    job,
    mode: StartMode.make({ attachments: false, request: "refresh" }),
    sessionID,
  });

  const value = NoDecision.make({});

  assert.ok(decided({ input: decisionInput, value }));
  assert.ok(!decided({ input: decisionInput, value: Option.some(value) }));
  assert.ok(!decided({ input: decisionInput, value: Option.none() }));

  const promoted = Schema.is(InvokeOutputs.promoted);

  const promoteInput = InvokeInputs.promoted.make({
    entries: [],
    requestId: RequestIdSchema.make("invoke-render"),
    sessionID,
  });

  assert.ok(promoted({ input: promoteInput, value: Option.none() }));

  const noObservation = undefined;

  assert.ok(
    promoted({ input: promoteInput, value: Option.some(noObservation) })
  );
  assert.ok(
    promoted({
      input: promoteInput,
      value: Option.some({
        base: active,
        hidden: false,
        promoted: true,
        superseded: noObservation,
      }),
    })
  );

  const probed = Schema.is(InvokeOutputs.probed);

  const probeInput = InvokeInputs.probed.make({
    at: EpochMillis.make(5),
    job,
    sessionID,
    ship: active,
  });

  const session = { idle: false, relocated: false };

  assert.ok(
    probed({
      input: probeInput,
      value: Option.some({ ...session, settledAt: noObservation }),
    })
  );
  assert.ok(!probed({ input: probeInput, value: Option.some(session) }));
});

test("a nested path-literal config runs its registered Effect action and named invoke", () =>
  runPromise(
    Effect.gen(function* nestedSources() {
      const noted = yield* Deferred.make<string>();
      const release = yield* Deferred.make<true>();

      const actor = yield* createEffectActor(extracted).pipe(
        Effect.provideService(NoteEvidence, {
          note: (id) => Deferred.succeed(noted, id).pipe(Effect.asVoid),
        }),
        Effect.provideService(ReadEvidence, {
          read: (id) => Deferred.await(release).pipe(Effect.as(id)),
        })
      );

      const reading = yield* sendAndAwait(actor, {
        id: "queued",
        ship: yield* Schema.decodeEffect(ShipState)(toStored(waiting)),
        source: "history:",
        type: "GO",
      });

      assert.deepEqual(Object.values(reading.getInputs()), [{ id: "queued" }]);
      assert.ok(reading.context.ship instanceof ShipState);
      assert.equal(yield* Deferred.await(noted), "HISTORY:queued");
      yield* Deferred.succeed(release, true);

      const done = yield* waitFor(actor, (snapshot) =>
        snapshot.matches({ live: { ready: "done" } })
      );

      assert.equal(done.context.source, "queued");
      assert.deepEqual(done.getInputs(), {});
    }).pipe(Effect.scoped)
  ));

test("Effect validation rejects bad state input, ancestor context, and non-ShipState values before effects run", () =>
  runPromise(
    Effect.gen(function* stateValidation() {
      // Lose the class identity without changing any of the decoded fields.
      const malformed = yield* Schema.decodeEffect(ShipState)(
        toStored(waiting)
      );

      Object.setPrototypeOf(malformed, Object.prototype);

      for (const [id, ship, source, field] of [
        ["", waiting, "known", "input"],
        ["queued", waiting, "", "context"],
        ["queued", malformed, "known", "context"],
      ] as const) {
        yield* Effect.scoped(
          Effect.gen(function* rejectsInvalidStateData() {
            let calls = 0;

            const reached = Effect.sync(() => {
              calls += 1;
            });

            const actor = yield* createEffectActor(extracted).pipe(
              Effect.provideService(NoteEvidence, { note: () => reached }),
              Effect.provideService(ReadEvidence, {
                read: () => reached.pipe(Effect.as("wrong")),
              })
            );

            yield* sendAndAwait(actor, {
              id,
              ship,
              source,
              type: "GO",
            });

            const failed = yield* waitFor(
              actor,
              (snapshot) =>
                snapshot.status === "error" ||
                snapshot.matches({ live: { ready: "done" } })
            );

            assert.equal(failed.status, "error");
            assert.ok(isActorValidationError(failed.error));
            assert.equal(failed.error.boundary, `state.${field}`);
            assert.equal(calls, 0);
          })
        );
      }
    })
  ));

test("a ship whose input is no longer queued pauses the same way from every handler", () => {
  // The context hook sees the ship waiting or active; a cancelled or rejected input finds it waiting.
  const fromWaiting = unqueued(waiting, "Compacted.");
  const fromActive = unqueued(active, "Compacted.");

  assert.ok(isPaused(fromWaiting));
  assert.deepEqual(toStored(fromActive), toStored(fromWaiting));

  const {
    admitting: _admitting,
    awaiting: _awaiting,
    inbox: _inbox,
    lastHostFailure: _lastHostFailure,
    notices: _notices,
    plan: _plan,
    wokeAt: _wokeAt,
    ...kept
  } = fields;

  assert.deepEqual(toStored(fromWaiting), {
    ...kept,
    reason: "Compacted.",
    status: "paused",
    step: "fix:directorate-20260101000000-aaaaaa",
  });
});

test("a consumed turn drops its input, plan, and wake but keeps what it awaits", () => {
  const used = consumed(active);

  assert.ok(isActive(used));
  assert.equal(used.inbox, undefined);
  assert.equal(used.plan, undefined);
  assert.equal(used.wokeAt, undefined);
  assert.deepEqual(used.awaiting, fields.awaiting);
  assert.deepEqual(used.notices, fields.notices);
  assert.equal(used.admitting, fields.admitting);
  assert.equal(used.lastHostFailure, fields.lastHostFailure);
});

test("ship status and inbox delivery are independent, even at raw negative zero", () => {
  const deliveredId = MessageIdSchema.make("msg_delivered");
  const at = EpochMillis.make(-0);

  for (const status of ["waiting", "active", "paused", "complete"] as const) {
    const ship = ShipState.make({ ...fields, status });

    assert.equal(
      isShipRunning(ship),
      status === "waiting" || status === "active"
    );
    assert.equal(isShipComplete(ship), status === "complete");
    assert.equal(isPaused(ship), status === "paused");
    assert.equal(queued(ship), MARKER);

    const next = delivered(ship, deliveredId, at);

    assert.equal(next.status, status === "waiting" ? "active" : status);
    assert.equal(next.origin, deliveredId);
    assert.equal(next.needsAttachments, false);
    assert.equal(next.lastHostFailure, undefined);
    assert.equal(queued(next), undefined);
    assert.deepEqual(toStored(next).inbox, {
      deliveredAt: -0,
      id: deliveredId,
    });
  }
});

test("clear and enqueue leave no old turn fields; a pause retains exactly the queued input and its failure hint", () => {
  const {
    admitting: _admitting,
    awaiting: _awaiting,
    inbox: _inbox,
    lastHostFailure: _lastHostFailure,
    notices: _notices,
    plan: _plan,
    wokeAt: _wokeAt,
    ...kept
  } = toStored(active);

  const cleaned = clearTurnState(active);
  const inbox = { id: MessageIdSchema.make("msg_next") };

  assert.deepEqual(toStored(cleaned), kept);
  assert.deepEqual(toStored(enqueued(active, inbox, true)), {
    ...kept,
    inbox,
    needsAttachments: true,
    status: "waiting",
  });
  assert.deepEqual(toStored(paused(active, "Hold.")), {
    ...kept,
    inbox: fields.inbox,
    lastHostFailure: fields.lastHostFailure,
    reason: "Hold.",
    status: "paused",
  });
});

test("step selectors distinguish the two seal-free steps and match rechecks by seal alone", () => {
  const other = SealIdSchema.make("directorate-20260102000000-bbbbbb");
  const review = ReviewStep.make({});
  const finish = FinishStep.make({});

  assert.ok(isReviewStep(review));
  assert.ok(isFinishStep(finish));
  assert.ok(!isReviewStep(finish));
  assert.ok(!isFinishStep(review));
  const { step } = unplanned(waiting);

  assert.ok(!isReviewStep(step));
  assert.ok(!isFinishStep(step));
  assert.ok(!rechecks(fields.step, SEAL));

  for (const fingerprint of ["old-target", "new-target"]) {
    const recheck = RecheckStep.make({ fingerprint, seal: SEAL });

    assert.ok(rechecks(recheck, SEAL));
    assert.ok(!rechecks(recheck, other));
  }
});

test("the next step records which review action was chosen and the exact seal or target it uses", () => {
  const seal = bareSeal({
    regions: [
      Region.make({
        file: "file.ts",
        id: "R1",
        newEnd: 1,
        newStart: 1,
        patchEnd: 1,
        patchStart: 0,
        readBy: [],
      }),
    ],
  });

  const reported = bareSeal({ ...seal, reportedAt: DateTime.makeUnsafe(1) });

  const ledger = Schema.decodeSync(Schema.fromJsonString(Ledger))(
    readFileSync(new URL("../stored/ledger.json", import.meta.url), "utf-8")
  );

  const current = {
    fingerprint: reported.fingerprint,
    ledger,
    reviews: 1,
    seal: reported,
  };

  const encode = Schema.encodeSync(StepFromStored);

  for (const [observation, spelling] of [
    [{ reviews: 0 }, "review"],
    [{ ...current, seal }, `resume:${seal.id}`],
    [{ ...current, fingerprint: "changed" }, `recheck:${reported.id}:changed`],
    [current, `fix:${reported.id}`],
    [{ ...current, ledger: emptyLedger }, "finish"],
  ] as const) {
    const decision = decideShip(
      { ...fields, request: "", step: undefined },
      observation
    );

    assert.ok(ShipDecisionSchema.isAnyOf(["Proceed"])(decision));
    assert.equal(encode(decision.step), spelling);
  }
});

test("policy progress, stop, completion, and resume touch only their own record fields", () => {
  const recorded = toStored(active);

  assert.ok("step" in recorded);

  const { step: _step, ...withoutStep } = recorded;

  const step = FinishStep.make({});

  const run = {
    boot: BootIdSchema.make("boot-2"),
    location: "/current",
    pid: 7,
  };

  assert.deepEqual(toStored(proceeding(active, "Next.", step)), {
    ...recorded,
    reason: "Next.",
    rounds: fields.rounds + 1,
    step: "finish",
  });

  const stoppedShip = stopped(active, "Stop.", "Try again.");

  assert.deepEqual(toStored(stoppedShip), {
    ...withoutStep,
    reason: "Stop.",
    recovery: "Try again.",
    status: "paused",
  });
  assert.deepEqual(toStored(completed(active, "Done.")), {
    ...withoutStep,
    reason: "Done.",
    status: "complete",
  });
  assert.ok(isPaused(stoppedShip));
  assert.deepEqual(toStored(resumed(stoppedShip, run)), {
    ...withoutStep,
    ...run,
    needsAttachments: false,
    reason: "Stop.",
    reviewsAtResume: fields.chain.length,
    rounds: 0,
  });
});

test("a stale plan is dropped with its step; a resolved admission only clears admitting", () => {
  const stale = unplanned(waiting);
  const recorded = toStored(waiting);

  assert.ok("step" in recorded);

  const { plan: _plan, step: _step, ...withoutPlan } = recorded;

  assert.deepEqual(toStored(stale), withoutPlan);

  const confirmed = admitted(waiting);
  const { admitting: _admitting, ...confirmedFields } = toStored(waiting);

  assert.deepEqual(toStored(confirmed), confirmedFields);
});

test("a new ship is active with no seals, rounds, or reviews counted", () => {
  const ship = startShip({
    boot: BootIdSchema.make("boot-1"),
    id: fields.id,
    location: "/repo",
    pid: 42,
    request: "",
    startedAt: EpochMillis.make(7),
    step: ReviewStep.make({}),
  });

  assert.ok(isActive(ship));

  assert.deepEqual(toStored(ship), {
    boot: "boot-1",
    chain: [],
    id: fields.id,
    location: "/repo",
    pid: 42,
    reason: "Waiting for the initial Directorate review.",
    request: "",
    reviewsAtResume: 0,
    rounds: 0,
    startedAt: 7,
    status: "active",
    step: "review",
  });
});

test("the class codec sorts stored fields and the writer omits an absent last step", () => {
  const encode = Schema.encodeSync(ShipState);
  const rawKeys = Object.keys(encode(waiting));

  assert.deepEqual(rawKeys, rawKeys.toSorted());
  assert.equal(encode(waiting).step, `fix:${SEAL}`);
  assert.ok(!Object.hasOwn(toStored(unplanned(waiting)), "step"));
});

test("an attached seal joins the chain", () => {
  const next = appendSealToChain(
    waiting,
    SealIdSchema.make("directorate-20260102000000-bbbbbb")
  );

  assert.ok(isWaiting(next));
  assert.deepEqual(next.chain, [
    ...fields.chain,
    "directorate-20260102000000-bbbbbb",
  ]);
});

test("an observed chain replaces the chain; only a manual command recounts the review allowance", () => {
  const chain = [
    "directorate-20260101000000-aaaaaa",
    "directorate-20260102000000-bbbbbb",
    "directorate-20260103000000-cccccc",
  ].map((id) => SealIdSchema.make(id));

  const automatic = observed(waiting, chain, false);
  const manual = observed(waiting, chain, true);

  assert.ok(isWaiting(automatic));
  assert.deepEqual(automatic.chain, chain);
  assert.equal(automatic.reviewsAtResume, fields.reviewsAtResume);
  assert.equal(manual.reviewsAtResume, 3);
});

test("a rewound ship is one round back, never below zero, with no step", () => {
  const back = rewound(waiting);

  assert.ok(isWaiting(back));
  assert.equal(back.rounds, 0);
  assert.equal(back.step, undefined);
  assert.equal(rewound(back).rounds, 0);
  assert.deepEqual(
    toStored(rewound(ShipState.make({ ...waiting, rounds: 3 }))),
    {
      ...toStored(back),
      rounds: 2,
    }
  );
});

test("a plan is set, then marked rendered; a ship without one is unchanged", () => {
  const plan = {
    id: MessageIdSchema.make("msg_next"),
    origin: MessageIdSchema.make("msg_o"),
    rendered: false,
    text: "Go.",
  };

  const next = planned(unplanned(waiting), plan);

  assert.ok(isWaiting(next));
  assert.deepEqual(next.plan, plan);
  assert.deepEqual(planRendered(next).plan, { ...plan, rendered: true });

  const bare = unplanned(waiting);
  assert.equal(planRendered(bare), bare);
});

test("an admitting ship is marked until its admission resolves", () => {
  const ready = admitted(waiting);

  assert.deepEqual(toStored(admitting(ready)), {
    ...toStored(ready),
    admitting: true,
  });
});

test("a claimed ship names its new boot and process; a traced one its origin, attachments delivered", () => {
  const ours = claimed(waiting, BootIdSchema.make("boot-2"), 7);

  assert.equal(ours.boot, "boot-2");
  assert.equal(ours.pid, 7);
  assert.equal(ours.location, fields.location);
  assert.equal(ours.id, fields.id);

  const known = traced(
    ShipState.make({ ...active, needsAttachments: true }),
    MessageIdSchema.make("msg_x")
  );

  assert.ok(isActive(known));
  assert.deepEqual(known.inbox, active.inbox);
  assert.equal(known.origin, "msg_x");
  assert.equal(known.needsAttachments, false);
});

test("subagents seen running are awaited alongside those already awaited", () => {
  const next = awaited(waiting, {
    [CHILD]: EpochMillis.make(7),
    [SessionIdSchema.make("ses_other")]: EpochMillis.make(6),
  });

  assert.deepEqual(next.awaiting, { ses_child: 7, ses_other: 6 });
});

test("a queued notice is recorded by inbox ID; its delivery drops it and its subagent and wakes the ship", () => {
  const withNotice = noticeQueued(
    waiting,
    MessageIdSchema.make("msg_notice2"),
    SessionIdSchema.make("ses_child")
  );

  assert.deepEqual(withNotice.notices, {
    msg_notice: "ses_child",
    msg_notice2: "ses_child",
  });

  const woke = markShipWoken(
    withNotice,
    MessageIdSchema.make("msg_notice2"),
    SessionIdSchema.make("ses_child"),
    EpochMillis.make(11)
  );

  assert.ok(isWaiting(woke));
  assert.deepEqual(woke.notices, { msg_notice: "ses_child" });
  assert.deepEqual(woke.awaiting, {});
  assert.equal(woke.wokeAt, 11);
  const { awaiting: _awaiting, notices: _notices, ...bare } = fields;

  assert.deepEqual(
    markShipWoken(
      ShipState.make({ ...bare, status: "waiting" }),
      MessageIdSchema.make("msg_9"),
      SessionIdSchema.make("ses_x"),
      EpochMillis.make(3)
    ).notices,
    {}
  );
});

test("a host failure while queued is recorded", () => {
  assert.equal(hostFailed(waiting, "boom").lastHostFailure, "boom");
});

test("a step equals another of the same form and fields", () => {
  assert.ok(
    Equal.equals(FixStep.make({ seal: SEAL }), FixStep.make({ seal: SEAL }))
  );
  assert.ok(
    !Equal.equals(
      FixStep.make({ seal: SEAL }),
      FixStep.make({
        seal: SealIdSchema.make("directorate-20260102000000-bbbbbb"),
      })
    )
  );
});
