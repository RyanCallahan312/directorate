import { test } from "bun:test";
import assert from "node:assert/strict";

import { Struct, Arbitrary, Effect, Result, Schema } from "effect";

import { Dispatch } from "../../../src/dispatch/run.ts";
import { Directive, Gates } from "../../../src/report/directive.ts";
import {
  abandoned,
  halted,
  initialCustody,
  Recovery,
} from "../../../src/review/custody.ts";
import { Window } from "../../../src/review/window.ts";
import {
  admit,
  AdmissionDecisionSchema,
  BackgroundWrite,
  Lockdown,
  NotOwner,
  SealReported,
  ToolCall,
} from "../../../src/seal/door.ts";
import type { Seal } from "../../../src/seal/record.ts";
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
};

test("P-CLOCK: exact drain and lock boundaries", () => {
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
          if (Schema.is(Schema.instanceOf(assert.AssertionError))(error)) {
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
      const reported = filing.reportedAt !== undefined;

      for (const holder of [owner.session, undefined]) {
        if (filing.abandoned === true && holder === undefined) {
          continue;
        }

        const seal = bareSeal({
          ...filing,
          ...windowFields(window),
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
        ...windowFields(Window.open(at(0), 12)),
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
        ship: "8e651aab-1f61-43d4-8a2d-9890bdb86d2b",
      })
    )
  );

test("P-CUSTODY: halt and abandonment preserve legacy custody and other groups", () => {
  const old = actor("liaison", 1);
  const initial = initialCustody(undefined, "/local", 10);
  assert.equal(initial.owner, "directorate_liaison");
  assert.equal(initial.ownerSession, undefined);

  for (const owner of [undefined, old]) {
    const seal = bareSeal(
      Struct.assign(custodyFixture(owner), {
        abandoned: undefined,
        halted: undefined,
        previousOwnerSessions: [session(3)],
        recovery: Recovery.make({
          admitted: true,
          admittedAt: at(4),
          id: message(1),
          ownerSession: old.session,
        }),
        resumedAt: at(3),
      })
    );

    const changed = abandoned(halted(seal));
    assert.deepEqual(
      Struct.assign(changed, {}),
      Struct.assign(seal, { abandoned: true, halted: true }),
      "P-CUSTODY only abandonment and halt change"
    );
    assert.equal(
      encodeSeal(abandoned(changed)),
      encodeSeal(changed),
      "reapplying abandonment preserves the seal value"
    );
    validSeal(changed);
  }
});

const windowFields = ({ budgetMinutes, createdAt, deadline }: Window) => ({
  budgetMinutes,
  createdAt,
  deadline,
});
