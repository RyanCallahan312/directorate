import assert from "node:assert/strict";
import { test } from "node:test";

import { Arbitrary, DateTime, Effect, Result, Schema } from "effect";

import { Dispatch } from "../../../src/feature/dispatch/lifecycle.ts";
import { Directive, Gates } from "../../../src/feature/report/directive.ts";
import {
  admit,
  AdmissionDecisionSchema,
  BackgroundWrite,
  Lockdown,
  NotOwner,
  RecoveryWake,
  SealReported,
  ShipLink,
  Takeover,
  ToolCall,
} from "../../../src/seal/door.ts";
import type { Seal } from "../../../src/seal/record.ts";
import {
  abandoned,
  halted,
  initialCustody,
  recordWakeAdmitted,
  Recovery,
  resumedBy,
  waking,
} from "../../../src/workflow/review/custody.ts";
import { overdueAt } from "../../../src/workflow/review/logic.ts";
import { ShipIdSchema } from "../../../src/workflow/review/ship-link.ts";
import { Window } from "../../../src/workflow/review/window.ts";
import { bareSeal } from "../../fixtures.ts";
import { check } from "../../property.ts";
import {
  actor,
  at,
  call,
  encodeSeal,
  epoch,
  message,
  region,
  session,
  validSeal,
} from "./fixtures.ts";

const drainLength = (elapsed: number) => {
  if (elapsed < 720_000) {
    return Math.max(1, elapsed) / 2;
  }

  return elapsed <= 1_800_000 ? 360_000 : elapsed / 5;
};

// Adapt the clock at this seam when overdueAt itself accepts an instant.
const isOverdue = (seal: Seal, now: DateTime.Utc) =>
  overdueAt(seal, DateTime.toEpochMillis(now));

const windowEdges = (elapsed: number, budgetMinutes: number) => {
  const end = epoch + elapsed;
  const drain = end - drainLength(elapsed);
  const earliest = Math.ceil(drain) - epoch;

  const window = Window.make({
    budgetMinutes,
    createdAt: at(0),
    deadline: at(elapsed),
  });

  const phase = (offset: number) => window.phaseAt(at(offset));

  assert.equal(
    window.drainsAt,
    drain,
    "P-CLOCK threshold uses endpoints, not stored budget"
  );
  assert.equal(
    phase(earliest - 1),
    "normal",
    "P-CLOCK real instant just before drain"
  );
  assert.equal(phase(-1), "normal", "P-CLOCK before creation");

  if (earliest < elapsed) {
    assert.equal(
      phase(earliest),
      "drain",
      "P-CLOCK first representable drain instant"
    );
  }

  if (earliest + 1 < elapsed) {
    assert.equal(
      phase(earliest + 1),
      "drain",
      "P-CLOCK one millisecond into drain"
    );
  }

  assert.equal(
    phase(elapsed - 1),
    earliest < elapsed ? "drain" : "normal",
    "P-CLOCK phase just before lock"
  );
  assert.equal(phase(elapsed), "locked", "P-CLOCK deadline is inclusive");
  assert.equal(phase(elapsed + 1), "locked", "P-CLOCK phase after deadline");
  const seal = bareSeal({ ...window });
  assert.equal(
    isOverdue(seal, at(elapsed + 119_999)),
    false,
    "P-CLOCK overdue is separate from lock"
  );
  assert.equal(
    isOverdue(seal, at(elapsed + 120_000)),
    true,
    "P-CLOCK grace exact boundary"
  );
  assert.equal(
    isOverdue(seal, at(elapsed + 120_001)),
    true,
    "P-CLOCK after grace"
  );
};

test("P-CLOCK: exact drain, lock and grace boundaries", () => {
  for (const elapsed of [
    0, 1, 2, 120_001, 719_999, 720_000, 720_001, 1_799_999, 1_800_000,
    1_800_003,
  ]) {
    for (const budgetMinutes of [-7, 0, 2, 15.5, 400]) {
      windowEdges(elapsed, budgetMinutes);
    }
  }
});

const bounded = (min: number, max: number) =>
  Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(min),
    Schema.isLessThanOrEqualTo(max)
  );

const WindowRecipeSchema = Schema.Struct({
  budgetMinutes: bounded(-100, 500),
  elapsed: bounded(0, 9_000_000),
});

test("P-CLOCK: generated elapsed spans and independent stored budgets", () => {
  let checked = 0;
  Effect.runSync(
    check(
      Arbitrary.schema(WindowRecipeSchema),
      ({ budgetMinutes, elapsed }) => {
        try {
          windowEdges(elapsed, budgetMinutes);
        } catch (error) {
          if (error instanceof assert.AssertionError) {
            return Effect.fail(error.message);
          }

          throw error;
        }

        checked += 1;

        return Effect.succeed(true);
      },
      { runs: 128, seed: "sem-policy-v1" }
    )
  );
  assert.equal(checked, 128);
});

test("P-CLOCK: reversed window is rejected, equality is accepted", () => {
  const decode = Schema.decodeUnknownResult(Window);

  const reversed = decode({
    budgetMinutes: 5,
    createdAt: at(1),
    deadline: at(0),
  });

  assert.ok(
    Result.isFailure(reversed),
    "P-CLOCK decoder rejects a reversed window"
  );
  assert.match(
    String(reversed.failure),
    /deadline must not precede createdAt/u
  );
  assert.ok(
    Result.isSuccess(
      decode({ budgetMinutes: 5, createdAt: at(0), deadline: at(0) })
    )
  );
});

const admission = (result: ReturnType<typeof admit>) =>
  Result.match(result, {
    onFailure: (failure) => failure,
    onSuccess: (value) =>
      AdmissionDecisionSchema.match(value, {
        RunAndCommit: () => "write",
        RunReadOnly: () => "read",
        SkipBody: () => "skip",
      }),
  });

type Facts = Parameters<typeof admit>[2];

const checkTools = (seal: Seal, facts: Facts, by: ToolCall["actor"]) => {
  const tool = "directorate_report";
  const wrongOwner = new NotOwner({ seal: seal.id, tool });
  const locked = new Lockdown({ agent: by.agent, seal: seal.id, tool });

  const reported = new SealReported({
    autoReported: seal.autoReported === true,
    seal: seal.id,
  });

  for (const callers of ["owner", "participants"] as const) {
    for (const lockdown of ["catalog", "exempt"] as const) {
      const wouldLock =
        facts.phase === "locked" && !facts.keeps && lockdown === "catalog";

      const whileOpen = wouldLock ? locked : "write";

      const open =
        callers === "owner" && seal.ownerSession !== by.session
          ? wrongOwner
          : whileOpen;

      const shown = ToolCall.make({
        actor: by,
        callers,
        lockdown,
        reported: "shown",
        tool,
      });

      const refused = ToolCall.make({
        actor: by,
        callers,
        lockdown,
        reported: "refused",
        tool,
      });

      assert.deepEqual(
        admission(admit(seal, shown, facts)),
        seal.reportedAt ? "read" : open,
        "Door reported > owner > lockdown precedence (shown)"
      );
      assert.deepEqual(
        admission(admit(seal, refused, facts)),
        seal.reportedAt ? reported : open,
        "Door reported/refused preserves autoReported and error payload"
      );
    }
  }
};

test("W1e-P1: Door admits every writer with reported, owner and lockdown precedence", () => {
  const owner = actor("liaison", 1);
  const outsider = actor("auditor", 2);
  const window = Window.open(at(0), 30);

  for (const [phase, now] of [
    ["normal", at(0)],
    ["drain", at(1_440_000)],
    ["locked", at(1_920_000)],
  ] as const) {
    // Explicit false is allowed on disk, even though current manual filing omits it.
    const cases = [
      { abandoned: undefined, autoReported: undefined, reportedAt: undefined },
      { abandoned: undefined, autoReported: undefined, reportedAt: at(0) },
      { abandoned: undefined, autoReported: false, reportedAt: at(0) },
      { abandoned: phase !== "locked", autoReported: true, reportedAt: now },
    ];

    for (const filing of cases) {
      const reported = Boolean(filing.reportedAt);

      for (const holder of [owner.session, undefined]) {
        if (filing.abandoned && holder === undefined) {
          continue;
        }

        const seal = bareSeal({
          ...filing,
          ...window,
          directive: reported
            ? Directive.make({ reasons: [], status: "complete" })
            : undefined,
          ownerSession: holder,
        });

        for (const keeps of [false, true]) {
          const facts = { keeps, phase };
          assert.equal(
            admission(admit(seal, BackgroundWrite.make({}), facts)),
            reported ? "skip" : "write",
            "Door BackgroundWrite"
          );
          assert.equal(
            admission(admit(seal, RecoveryWake.make({}), facts)),
            reported ? "skip" : "write",
            "Door RecoveryWake"
          );
          assert.equal(
            admission(admit(seal, Takeover.make({}), facts)),
            reported ? "read" : "write",
            "Door Takeover"
          );
          assert.equal(
            admission(admit(seal, ShipLink.make({}), facts)),
            "write",
            `Door ShipLink reported=${reported}`
          );
          checkTools(seal, facts, owner);
          checkTools(seal, facts, outsider);
        }
      }
    }
  }
});

const custodyFixture = (owner: Parameters<typeof initialCustody>[0]) =>
  abandoned(
    halted(
      bareSeal({
        ...initialCustody(owner, "/local", 10),
        ...Window.open(at(0), 12),
        children: [
          Dispatch.make({
            agent: "directorate_auditor",
            call: call(1),
            endedAt: at(1),
            prompt: "question",
            session: session(4),
            startedAt: at(0),
            status: "completed",
          }),
        ],
        directive: Directive.make({ reasons: ["coverage"], status: "partial" }),
        fingerprint: "patch",
        gates: Gates.make({ coverage: ["R1"], freshness: "changed" }),
        regions: [region()],
        reportedAt: at(2),
        ship: ShipIdSchema.make("8e651aab-1f61-43d4-8a2d-9890bdb86d2b"),
      })
    )
  );

test("P-CUSTODY: first takeover, same owner, no owner and repeated owner preserve other groups", () => {
  const old = actor("liaison", 1);
  const next = actor("liaison", 2);
  const earlier = session(3);
  const initial = initialCustody(undefined, "/local", 10);
  assert.equal(initial.owner, "directorate_liaison");
  assert.equal(initial.ownerSession, undefined);

  for (const [owner, by, prior, expected] of [
    [undefined, next, undefined, undefined],
    [old, old, undefined, undefined],
    [old, next, undefined, [old.session]],
    [old, next, [earlier], [earlier, old.session]],
    [old, next, [earlier, old.session], [earlier, old.session]],
  ] as const) {
    const seal = bareSeal({
      ...custodyFixture(owner),
      previousOwnerSessions: prior,
    });

    const changed = resumedBy(seal, by, 11, at(3));
    assert.deepEqual(
      changed.previousOwnerSessions,
      expected,
      "P-CUSTODY old session archived exactly once"
    );
    assert.deepEqual(
      {
        ...changed,
      },
      {
        ...seal,
        halted: false,
        owner: by.agent,
        ownerSession: by.session,
        pid: 11,
        previousOwnerSessions: expected,
        resumedAt: at(3),
      },
      "P-CUSTODY only the resume fields change"
    );
    assert.equal(
      encodeSeal(abandoned(changed)),
      encodeSeal(changed),
      "reapplying abandonment preserves the seal value"
    );
    validSeal(changed);
  }
});

test("P-CUSTODY: wake intent and acknowledgement preserve payload and record their own PID", () => {
  const owner = actor("liaison", 1);
  const seal = custodyFixture(owner);

  const recovery = Recovery.make({
    id: message(1),
    ownerSession: owner.session,
  });

  const pending = waking(seal, 20, recovery);
  assert.deepEqual(pending, bareSeal({ ...seal, pid: 20, recovery }));
  assert.equal(pending.recovery?.admittedAt, undefined);
  const admitted = recordWakeAdmitted(pending, 30, recovery, at(4));
  assert.deepEqual(
    admitted,
    bareSeal({
      ...seal,
      pid: 30,
      recovery: Recovery.make({
        ...recovery,
        admitted: true,
        admittedAt: at(4),
      }),
    }),
    "P-CUSTODY acknowledgement stores PID and admittedAt without changing wake identity"
  );
  validSeal(pending);
  validSeal(admitted);
});
