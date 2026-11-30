import assert from "node:assert/strict";
import { test } from "node:test";

import { Arbitrary, DateTime, Effect, Result, Schema } from "effect";

import { Actor } from "../../src/feature/agents/agent.ts";
import {
  Dispatch,
  followUpPrompt,
  launchTitle,
} from "../../src/feature/dispatch/lifecycle.ts";
import {
  claimed,
  enqueued,
  finished,
  inboxSettled,
  launched,
  reconciled,
  resumed,
  returned,
} from "../../src/feature/dispatch/settlement.ts";
import {
  currentSeverity,
  decide,
  reopen,
  resolvedTarget,
  unresolved,
  verdictError,
} from "../../src/feature/ledger/decide.ts";
import {
  Entry,
  Ledger,
  LedgerJson,
  nthEntryId,
  Verdict,
} from "../../src/feature/ledger/entry.ts";
import type { VerdictKind } from "../../src/feature/ledger/entry.ts";
import {
  assess,
  Directive,
  driftCleared,
  Gates,
  pushedBack,
} from "../../src/feature/report/directive.ts";
import {
  heldAfterFreshness,
  heldBeforeFreshness,
} from "../../src/feature/report/gates.ts";
import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import {
  admit,
  BackgroundWrite,
  Lockdown,
  NotOwner,
  RecoveryWake,
  SealReported,
  ShipLink,
  Takeover,
  ToolCall,
} from "../../src/seal/door.ts";
import { Seal, SealJson } from "../../src/seal/record.ts";
import { Anchor, Region } from "../../src/seal/region.ts";
import {
  abandoned,
  halted,
  Recovery,
  resumedBy,
  started,
  waking,
  woken,
} from "../../src/workflow/review/custody.ts";
import { overdueAt } from "../../src/workflow/review/logic.ts";
import { ShipIdSchema } from "../../src/workflow/review/ship-link.ts";
import { Window } from "../../src/workflow/review/window.ts";
import {
  decideShip,
  ShipDecisionSchema,
} from "../../src/workflow/ship/step.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { check } from "../property.ts";

const bounded = (max: number) =>
  Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(max)
  );

const RecipeSchema = Schema.Struct({
  length: bounded(7),
  offset: bounded(20_000_000),
  span: bounded(9_000_000),
});

type Recipe = typeof RecipeSchema.Type;

const recipes = Arbitrary.schema(RecipeSchema);
const session = (n: number) => SessionIdSchema.make(`ses_${n}`);
const message = (n: number) => MessageIdSchema.make(`msg_${n}`);
const call = (n: number) => CallIdSchema.make(`call_${n}`);
const at = (offset: number) => DateTime.makeUnsafe(1_767_225_600_000 + offset);

const actor = (role: "auditor" | "compliance" | "liaison", n: number) =>
  Actor.make({ agent: `directorate_${role}`, session: session(n) });

const policy = (name: string, property: (recipe: Recipe) => void) =>
  test(name, () => {
    Effect.runSync(
      check(
        recipes,
        (recipe) => {
          try {
            property(recipe);

            return Effect.succeed(true);
          } catch (error) {
            if (error instanceof assert.AssertionError) {
              return Effect.fail(error.message);
            }

            throw error;
          }
        },
        { runs: 128, seed: "sem-policy-v1" }
      )
    );
  });

const isSeal = Schema.is(Seal);
const encodeSeal = Schema.encodeSync(SealJson);
const decodeSeal = Schema.decodeSync(SealJson);
const isLedger = Schema.is(Ledger);
const encodeLedger = Schema.encodeSync(LedgerJson);
const decodeLedger = Schema.decodeSync(LedgerJson);

const validSeal = (seal: Seal) => {
  assert.ok(isSeal(seal), "revision is a valid Seal");
  const bytes = encodeSeal(seal);
  assert.equal(encodeSeal(decodeSeal(bytes)), bytes);
};

const validLedger = (ledger: Ledger) => {
  assert.ok(isLedger(ledger), "revision is a valid Ledger");
  const bytes = encodeLedger(ledger);
  assert.equal(encodeLedger(decodeLedger(bytes)), bytes);
};

const drainLength = (elapsed: number) => {
  if (elapsed < 720_000) {
    return Math.max(1, elapsed) / 2;
  }

  return elapsed <= 1_800_000 ? 360_000 : elapsed / 5;
};

policy(
  "P-CLOCK: Window uses the first representable drain instant and inclusive lock and grace",
  ({ offset, span }) => {
    const start = DateTime.toEpochMillis(at(offset));

    for (const elapsed of [
      0,
      1,
      2,
      120_001,
      719_999,
      720_000,
      720_001,
      1_799_999,
      1_800_000,
      1_800_003,
      span,
    ]) {
      const end = start + elapsed;
      const drain = end - drainLength(elapsed);
      const earliest = Math.ceil(drain);

      const window = Window.make({
        budgetMinutes: -7,
        createdAt: at(offset),
        deadline: at(offset + elapsed),
      });

      const phase = (ms: number) => window.phaseAt(DateTime.makeUnsafe(ms));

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
      assert.equal(phase(start - 1), "normal", "P-CLOCK before creation");

      if (earliest < end) {
        assert.equal(
          phase(earliest),
          "drain",
          "P-CLOCK first representable drain instant"
        );
      }

      if (earliest + 1 < end) {
        assert.equal(
          phase(earliest + 1),
          "drain",
          "P-CLOCK one millisecond into drain"
        );
      }

      assert.equal(
        phase(end - 1),
        earliest < end ? "drain" : "normal",
        "P-CLOCK phase just before lock"
      );
      assert.equal(phase(end), "locked", "P-CLOCK deadline is inclusive");
      assert.equal(phase(end + 1), "locked", "P-CLOCK phase after deadline");

      const seal = bareSeal({
        createdAt: window.createdAt,
        deadline: window.deadline,
      });

      assert.equal(
        overdueAt(seal, end + 119_999),
        false,
        "P-CLOCK overdue is separate from lock"
      );
      assert.equal(
        overdueAt(seal, end + 120_000),
        true,
        "P-CLOCK grace exact boundary"
      );
      assert.equal(overdueAt(seal, end + 120_001), true, "P-CLOCK after grace");
    }
  }
);

const admission = (result: ReturnType<typeof admit>) =>
  Result.match(result, {
    onFailure: (failure) => failure,
    onSuccess: (value) => value,
  });

type Facts = Parameters<typeof admit>[2];

const toolOutcomes = (seal: Seal, facts: Facts, by: Actor) => {
  const tool = "directorate_report";
  const notOwner = seal.ownerSession !== by.session;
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
      const open = callers === "owner" && notOwner ? wrongOwner : whileOpen;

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
        "Door reported > owner > lockdown precedence (refused)"
      );
    }
  }
};

policy(
  "W1e-P1: Door is total with writer-specific outcomes and precedence",
  ({ offset }) => {
    const owner = actor("liaison", offset);
    const outsider = actor("auditor", offset + 1);

    for (const reported of [false, true]) {
      for (const phase of ["normal", "drain", "locked"] as const) {
        const seal = bareSeal({
          autoReported:
            reported && phase === "locked" && offset % 2 === 0
              ? true
              : undefined,
          createdAt: at(offset),
          deadline: at(offset + 1_800_000),
          directive: reported
            ? Directive.make({ reasons: [], status: "complete" })
            : undefined,
          ownerSession: owner.session,
          reportedAt: reported
            ? at(offset + (phase === "locked" ? 1_920_000 : 0))
            : undefined,
        });

        for (const keeps of [false, true]) {
          const facts = { keeps, phase };
          assert.equal(
            admission(admit(seal, BackgroundWrite.make({}), facts)),
            reported ? "skip" : "write"
          );
          assert.equal(
            admission(admit(seal, RecoveryWake.make({}), facts)),
            reported ? "skip" : "write"
          );
          assert.equal(
            admission(admit(seal, Takeover.make({}), facts)),
            reported ? "read" : "write"
          );
          assert.equal(
            admission(admit(seal, ShipLink.make({}), facts)),
            "write",
            `Door ShipLink reported=${reported}`
          );
          toolOutcomes(seal, facts, owner);
          toolOutcomes(seal, facts, outsider);
        }
      }
    }
  }
);

const checkWake = (seal: Seal, owner: Actor, pid: number, offset: number) => {
  const recovery = Recovery.make({
    id: message(offset),
    ownerSession: owner.session,
  });

  const pending = waking(seal, pid, recovery);
  const when = at(offset + 1);
  const admitted = woken(pending, pid, recovery, when);

  assert.equal(pending.pid, pid);
  assert.equal(pending.recovery, recovery);
  assert.equal(recovery.admittedMillis, -Infinity);
  assert.equal(
    admitted.recovery?.id,
    recovery.id,
    "P-CUSTODY acknowledgement retains the pending message"
  );
  assert.equal(admitted.recovery?.ownerSession, owner.session);
  assert.equal(admitted.recovery?.admitted, true);
  assert.equal(admitted.recovery?.admittedMillis, DateTime.toEpochMillis(when));
  validSeal(pending);
  validSeal(admitted);
};

policy(
  "P-CUSTODY: resume preserves other field groups and archives a changed owner once",
  ({ offset }) => {
    const old = actor("liaison", offset);
    const next = actor("liaison", offset + 1);
    const earlier = session(offset + 2);
    const pid = offset + 10;
    const now = at(offset + 1);
    const initial = started(undefined, "/local", pid);
    assert.equal(initial.owner, "directorate_liaison");
    assert.equal(initial.ownerSession, undefined);

    for (const [owner, by, prior, expected] of [
      [undefined, next, [earlier], [earlier]],
      [old, old, [earlier], [earlier]],
      [old, next, [earlier], [earlier, old.session]],
      [old, next, [earlier, old.session], [earlier, old.session]],
    ] as const) {
      const seal = halted(
        abandoned(
          bareSeal({
            ...started(owner, "/local", pid),
            previousOwnerSessions: prior,
          })
        )
      );

      const changed = resumedBy(seal, by, pid + 1, now);

      assert.deepEqual(
        changed.previousOwnerSessions,
        expected,
        "P-CUSTODY old session archived exactly once"
      );
      assert.deepEqual(
        [changed.owner, changed.ownerSession, changed.pid, changed.resumedAt],
        [by.agent, by.session, pid + 1, now]
      );
      assert.equal(changed.halted, false);
      assert.equal(
        changed.abandoned,
        true,
        "resume does not clear abandonment"
      );
      assert.equal(changed.deadline, seal.deadline);
      assert.equal(changed.gates, seal.gates);
      assert.notEqual(
        abandoned(changed),
        changed,
        "same-value custody setter still rebuilds"
      );
      validSeal(changed);
      checkWake(changed, by, pid + 2, offset);
    }
  }
);

const dispatchCase = (offset: number) => {
  const startedAt = at(offset);
  const endedAt = at(offset + 1);
  const child = session(offset);

  const run = Dispatch.make({
    agent: "directorate_auditor",
    call: call(offset),
    description: "shared title",
    prompt: "question: q",
    startedAt,
    status: "launching",
  });

  return { child, endedAt, run, startedAt };
};

policy(
  "D1/D3/D4: Dispatch correlates claims, returns and rereads without inventing a revision",
  ({ offset }) => {
    const { child, endedAt, run, startedAt } = dispatchCase(offset);
    const neighbor = Dispatch.make({ ...run, call: call(offset + 1) });
    const first = launched(bareSeal({}), run);
    assert.ok(first);
    const unlinked = launched(first, neighbor);
    assert.ok(unlinked);

    assert.equal(
      claimed(unlinked, child, run.agent, run.description),
      undefined,
      "Dispatch missing correlation has no revision"
    );
    const linked = claimed(unlinked, child, run.agent, launchTitle(run));
    assert.ok(linked);
    assert.equal(linked.children[0]?.session, child);
    assert.equal(
      linked.children[1],
      neighbor,
      "Dispatch unmatched child identity"
    );
    assert.equal(
      claimed(linked, child, run.agent, launchTitle(neighbor)),
      undefined
    );
    assert.equal(
      finished(linked, session(offset + 1), "completed", endedAt, "execution"),
      undefined
    );

    const read = {
      busy: startedAt,
      ended: true,
      idle: endedAt,
      last: message(offset),
    };

    const stale = reconciled(linked, child, [], "completed", endedAt, {
      again: { ...read, last: message(offset + 1) },
      orphaned: false,
      read,
    });

    assert.equal(
      stale,
      undefined,
      "D4 same times are insufficient when last message changes"
    );

    const completed = reconciled(linked, child, [], "completed", endedAt, {
      again: { ...read },
      orphaned: false,
      read,
    });

    assert.ok(completed);
    assert.equal(completed.children[0]?.status, "completed");
    assert.deepEqual(
      returned(completed, run.call, child, "running", endedAt, false),
      { child, seal: undefined }
    );

    const childSwapped = returned(
      completed,
      run.call,
      session(offset + 2),
      "running",
      endedAt,
      false
    ).seal;

    assert.ok(childSwapped);
    assert.equal(childSwapped.children[0]?.status, "running");
    assert.equal(childSwapped.children[0]?.endedAt, undefined);
    const failureAt = at(offset + 6);

    const lateReturn = returned(
      completed,
      run.call,
      child,
      "failed",
      failureAt,
      false
    ).seal;

    assert.ok(lateReturn);
    assert.equal(lateReturn.children[0]?.status, "failed");
    assert.equal(
      lateReturn.children[0]?.endedAt,
      endedAt,
      "same-session failing return keeps the recorded end"
    );

    const lateExecution = finished(
      completed,
      child,
      "failed",
      failureAt,
      "execution"
    );

    assert.ok(lateExecution);
    assert.deepEqual(
      lateExecution.children[0]?.endedAt,
      failureAt,
      "live failure uses the event time"
    );
    assert.deepEqual(
      returned(linked, neighbor.call, undefined, "failed", endedAt, true).seal
        ?.children,
      [linked.children[0]]
    );

    const [ended] = completed.children;
    assert.ok(ended);
    assert.equal(launched(completed, ended), undefined);
    const later = Dispatch.make({ ...ended, call: call(offset + 2) });
    const two = bareSeal({ children: [ended, later] });
    const resumedOne = resumed(two, child);
    assert.ok(resumedOne);
    assert.equal(resumedOne.children[0], ended);
    assert.equal(resumedOne.children[1]?.status, "running");
    assert.equal(resumedOne.children[1]?.endedAt, undefined);

    for (const seal of [
      linked,
      completed,
      childSwapped,
      lateReturn,
      lateExecution,
      resumedOne,
    ]) {
      validSeal(seal);
    }
  }
);

policy(
  "D2: Dispatch settles only the matching follow-up and requires execution evidence",
  ({ offset }) => {
    const { child, endedAt, run } = dispatchCase(offset);
    const inbox = message(offset);
    const follow = Dispatch.make({ ...run, followUp: {}, session: child });
    const seal = bareSeal({ children: [follow] });

    assert.equal(enqueued(seal, child, inbox, follow.prompt), undefined);
    const queued = enqueued(seal, child, inbox, followUpPrompt(follow));
    assert.ok(queued);
    assert.equal(
      inboxSettled(queued, child, message(offset + 1), true, endedAt),
      undefined
    );
    assert.equal(
      finished(queued, child, "completed", endedAt, "execution"),
      undefined,
      "D2 execution cannot settle an undelivered follow-up"
    );
    const delivered = inboxSettled(queued, child, inbox, true, endedAt);
    assert.ok(delivered);
    assert.deepEqual(delivered.children[0]?.followUp, {
      delivered: true,
      inbox,
    });
    assert.equal(
      finished(delivered, child, "completed", endedAt, "idle"),
      undefined
    );
    const cancelled = inboxSettled(queued, child, inbox, false, endedAt);
    assert.ok(cancelled);
    assert.equal(cancelled.children[0]?.status, "failed");
    assert.deepEqual(cancelled.children[0]?.endedAt, endedAt);
    assert.equal(
      inboxSettled(delivered, child, inbox, false, endedAt),
      undefined
    );

    const completed = finished(
      delivered,
      child,
      "completed",
      endedAt,
      "execution"
    );

    assert.ok(completed);
    assert.equal(completed.children[0]?.status, "completed");
    assert.deepEqual(completed.children[0]?.endedAt, endedAt);

    for (const revision of [queued, delivered, completed, cancelled]) {
      validSeal(revision);
    }
  }
);

const entry = (id: number, raisedBy: Actor, offset: number) =>
  Entry.make({
    anchor: Anchor.make({ endLine: 1, line: 1, path: "src/a.ts", side: "new" }),
    consequence: "c",
    createdAt: at(offset),
    evidence: ["src/a.ts:1"],
    id: nthEntryId(id),
    kind: "defect",
    lens: "correctness",
    quote: "return true",
    raisedBy,
    severity: "minor",
    status: "open",
    title: `Entry ${id}`,
    trigger: "check",
    verdicts: [],
  });

const verdictBy =
  (by: Actor, offset: number) =>
  (
    verdict: VerdictKind,
    extra: Pick<Partial<Verdict>, "of" | "severity"> = {}
  ) =>
    Verdict.make({
      ...extra,
      at: at(offset + 1),
      by,
      evidence: ["src/a.ts:1"],
      rationale: "checked",
      verdict,
    });

const duplicateChain = (
  root: Entry,
  rest: readonly Entry[],
  verdict: ReturnType<typeof verdictBy>
) => {
  let ledger = Ledger.make({ entries: [root, ...rest], notes: [] });

  // Create the edges tail-first so each target is still open or confirmed when the verdict is recorded.
  for (const [index, candidate] of [...rest.entries()].toReversed()) {
    const target = ledger.entries[index];
    assert.ok(target);
    const duplicate = verdict("duplicate", { of: target.id });
    assert.equal(
      verdictError(candidate, duplicate.by, duplicate, ledger),
      undefined
    );
    ({ ledger } = decide(ledger, candidate.decided(duplicate)));
  }

  return ledger;
};

policy(
  "L-GRAPH: a root verdict reopens its whole pre-transition duplicate chain",
  ({ length, offset }) => {
    const auditor = actor("auditor", offset);
    const compliance = actor("compliance", offset + 1);
    const verdict = verdictBy(compliance, offset);
    const candidate = entry(1, auditor, offset);

    const root = candidate.decided(
      verdict("confirmed", { severity: "important" })
    );

    const rest = Array.from({ length: length + 2 }, (_, index) =>
      entry(index + 2, auditor, offset)
    );

    const graph = duplicateChain(root, rest, verdict);
    assert.deepEqual(unresolved(graph), []);
    const leaf = graph.entries.at(-1);
    assert.ok(leaf);
    assert.equal(resolvedTarget(graph, leaf), root);

    const refuted = verdict("refuted");
    assert.equal(verdictError(root, compliance, refuted, graph), undefined);
    const ended = decide(graph, root.decided(refuted));
    assert.deepEqual(
      ended.reopened,
      rest.map(({ id }) => id),
      "L-GRAPH all direct and transitive duplicates reopen"
    );

    for (const old of graph.entries.slice(1)) {
      const result = ended.ledger.entryById(old.id);
      assert.ok(result);
      assert.deepEqual(result.history, [
        ...(old.history ?? []),
        ...old.verdicts,
      ]);
      assert.deepEqual(result.verdicts, []);
      assert.equal(result.status, "open");
      assert.equal(result.severity, currentSeverity(old));
    }

    assert.equal(reopen(root, "new evidence").severity, "important");
    assert.notEqual(
      verdictError(candidate, compliance, verdict("resolved"), graph),
      undefined
    );
    const absent = decide(graph, entry(99, auditor, offset));
    assert.notEqual(
      absent.ledger,
      graph,
      "absent replacement still rebuilds Ledger"
    );
    assert.deepEqual(absent.ledger.entries, graph.entries);
    validLedger(ended.ledger);
  }
);

policy(
  "R-GATES: holds have ordered precedence and retain memory until refresh",
  ({ offset }) => {
    const { run } = dispatchCase(offset);

    const region = Region.make({
      file: "src/a.ts",
      id: `R${offset}`,
      newEnd: 2,
      newStart: 1,
      patchEnd: 2,
      patchStart: 1,
      readBy: [],
    });

    const dossier = emptyLedger.filed(
      entry(1, actor("auditor", offset), offset)
    );

    const model = `provider/model${offset}`;

    let seal = bareSeal({
      children: [run],
      gates: Gates.make({ coverage: ["Rprevious"] }),
      panel: [model],
      regions: [region],
    });

    const current = { fingerprint: `changed${offset}` };
    assert.equal(heldBeforeFreshness(seal, "locked"), undefined);
    assert.equal(
      heldAfterFreshness(seal, dossier, "locked", current),
      undefined
    );

    for (const expected of [
      { coverage: ["Rprevious", region.id] },
      { panel: [`${model}:0`] },
      { children: [run.call] },
    ]) {
      const hold = heldBeforeFreshness(seal, "drain");
      assert.deepEqual(
        hold?.remembered,
        expected,
        "R-GATES Coverage > Seats > Personnel"
      );
      assert.ok(hold);
      seal = pushedBack(seal, hold.remembered);
      validSeal(seal);
    }

    assert.equal(heldBeforeFreshness(seal, "drain"), undefined);
    const drift = heldAfterFreshness(seal, dossier, "drain", current);
    assert.deepEqual(
      drift?.remembered,
      { freshness: current.fingerprint },
      "R-GATES Drift before Dossier"
    );
    assert.ok(drift);
    seal = pushedBack(seal, drift.remembered);
    assert.deepEqual(
      heldAfterFreshness(seal, dossier, "drain", current)?.remembered,
      { open: ["F1:open:0:0"] }
    );

    const other = heldAfterFreshness(seal, dossier, "drain", {
      fingerprint: "other",
    });

    assert.ok(other);
    assert.deepEqual(
      heldAfterFreshness(
        pushedBack(seal, other.remembered),
        dossier,
        "drain",
        current
      )?.remembered,
      { freshness: current.fingerprint },
      "drift remembers only the last fingerprint"
    );

    const fresh = driftCleared(
      bareSeal({
        ...seal,
        freshnessUnverified: "prior read failed",
        staleFiles: ["src/a.ts"],
      })
    );

    assert.deepEqual(fresh.gates, Gates.make({}));
    assert.equal(fresh.staleFiles, undefined);
    assert.equal(fresh.freshnessUnverified, "prior read failed");
    assert.notEqual(seal.gates.remembering({}), seal.gates);
    assert.equal(
      assess(bareSeal({}), emptyLedger, {}, "locked").status,
      "complete",
      "lock alone does not make a Directive partial"
    );
    assert.equal(
      assess(seal, dossier, { stale: [] }, "locked").status,
      "stale"
    );
    validSeal(fresh);
  }
);

policy(
  "Ship policy returns a valid, exhaustively matchable decision for all three witnesses",
  ({ offset }) => {
    const progress = {
      id: ShipIdSchema.make("8e651aab-1f61-43d4-8a2d-9890bdb86d2b"),
      request: "review this change",
      reviewsAtResume: 0,
      rounds: 0,
    };

    const seal = bareSeal({
      directive: Directive.make({ reasons: [], status: "complete" }),
      regions: [
        Region.make({
          file: "src/a.ts",
          id: "R1",
          newEnd: 2,
          newStart: 1,
          ownerRead: true,
          patchEnd: 2,
          patchStart: 1,
          readBy: [],
        }),
      ],
      reportedAt: at(offset),
    });

    for (const [observation, expected] of [
      [{ reviews: 0 }, "proceed"],
      [{ error: "observation unavailable", reviews: 0 }, "pause"],
      [
        {
          fingerprint: seal.fingerprint,
          ledger: emptyLedger,
          reviews: 1,
          seal,
        },
        "conclude",
      ],
    ] as const) {
      const decision = decideShip(progress, observation);
      assert.ok(Schema.is(ShipDecisionSchema)(decision));
      assert.equal(
        ShipDecisionSchema.match(decision, {
          Conclude: () => "conclude",
          Pause: () => "pause",
          Proceed: ({ step }) => {
            assert.ok(step);

            return "proceed";
          },
        }),
        expected,
        "Ship decision witness"
      );
    }
  }
);
