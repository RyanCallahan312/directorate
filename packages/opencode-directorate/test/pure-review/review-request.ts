import assert from "node:assert/strict";
import { test } from "node:test";

import { SessionMessage } from "@opencode/schema/session-message";
import { DateTime, Effect, Result, Schema } from "effect";
import { TestClock } from "effect/testing";

import { Actor, agentOf, budgetLine } from "../../src/feature/agents/agent.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { StoreVersion } from "../../src/records/records.ts";
import { Seal } from "../../src/seal/record.ts";
import { withBudgetFooter } from "../../src/seal/sessions.ts";
import { interruptedReview } from "../../src/workflow/review/interrupted.ts";
import * as protocol from "../../src/workflow/review/protocol.ts";
import {
  parseRequest,
  recheckFlag,
  requestText,
  startsWithRecheck,
} from "../../src/workflow/review/request.ts";
import { budget, Window } from "../../src/workflow/review/window.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise } from "../logs.ts";

const SEAL = "directorate-20261126120000-abc123";

test("recheckFlag reads a leading --recheck, with or without a seal", () => {
  assert.deepEqual(recheckFlag("--recheck"), { rest: "", seal: undefined });
  assert.deepEqual(recheckFlag(`--recheck ${SEAL}`), { rest: "", seal: SEAL });
  assert.deepEqual(recheckFlag(`--recheck=${SEAL}`), { rest: "", seal: SEAL });
  assert.deepEqual(recheckFlag(`  \n--recheck ${SEAL}`), {
    rest: "",
    seal: SEAL,
  });
  assert.deepEqual(recheckFlag(`--recheck ${SEAL}  focus on auth `), {
    rest: "focus on auth",
    seal: SEAL,
  });
  assert.deepEqual(recheckFlag("--recheck focus on auth"), {
    rest: "focus on auth",
    seal: undefined,
  });
});

test("recheckFlag leaves a bad --recheck= value in the rest, for the command to refuse", () => {
  assert.deepEqual(recheckFlag("--recheck=bad"), {
    rest: "=bad",
    seal: undefined,
  });
});

test("recheckFlag needs the flag itself, first and in lower case", () => {
  assert.equal(recheckFlag("--rechecks"), undefined);
  assert.equal(recheckFlag("review --recheck"), undefined);
  assert.equal(recheckFlag("--RECHECK"), undefined);
  assert.equal(recheckFlag(""), undefined);
});

test("startsWithRecheck matches a leading --recheck in any case", () => {
  assert.equal(startsWithRecheck("--recheck"), true);
  assert.equal(startsWithRecheck("  --ReCheck=x"), true);
  assert.equal(startsWithRecheck(`--recheck ${SEAL} more`), true);
  assert.equal(startsWithRecheck("--rechecks"), false);
  assert.equal(startsWithRecheck("please --recheck"), false);
});

test("Review scope is leading-only and leaves the original body alone without a leading flag", () => {
  const literal = "  review --scope local and explain why \n";
  const body = Result.getOrThrow(parseRequest(literal));

  assert.equal(body.body, literal);
  assert.equal(body.scope, undefined);

  const scoped = Result.getOrThrow(
    parseRequest(" \n--scope=local audit auth  ")
  );

  assert.equal(scoped.body, "audit auth");
  assert.equal(scoped.scope, "local");
  assert.equal(
    Result.match(parseRequest("--scope unknown"), {
      onFailure: (message) => message,
      onSuccess: () => "accepted",
    }),
    "Use --scope branch, --scope local, or --scope repository."
  );
});

test("a bare Review asks while a bare Ship uses defaults; a scope or body makes both carry the request", () => {
  const bare = Result.getOrThrow(parseRequest("  "));

  assert.match(requestText(bare, "ask"), /use the question tool/u);
  assert.match(
    requestText(bare, "defaults"),
    /Do not ask about mode or panel\./u
  );

  for (const text of ["--scope branch", "audit auth"]) {
    const request = Result.getOrThrow(parseRequest(text));

    assert.equal(requestText(request, "ask"), requestText(request, "defaults"));
    assert.match(
      requestText(request, "ask"),
      /Interpret it as natural language/u
    );
  }
});

test("budget: drain is at least 20% and up to 6 minutes; lock at deadline", async () => {
  const T0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

  const cases = [
    [20, 13, "normal"],
    [20, 14.5, "drain"],
    [60, 49, "drain"],
    [20, 20.1, "locked"],
  ] as const;

  await runPromise(
    Effect.gen(function* testBudget() {
      for (const [minutes, elapsed, phase] of cases) {
        const window = Window.open(T0, minutes);
        yield* TestClock.setTime(DateTime.toEpochMillis(T0) + elapsed * 60_000);
        assert.equal((yield* budget(window)).phase, phase);
      }
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("budget lines are written for each role", async () => {
  const now = Date.parse("2026-01-01T00:00:00Z");

  const s = Window.make({
    budgetMinutes: 10,
    createdAt: DateTime.makeUnsafe(now - 9 * 60_000),
    deadline: DateTime.makeUnsafe(now + 60_000),
  });

  await runPromise(
    Effect.gen(function* testBudgetLines() {
      yield* TestClock.setTime(now);
      assert.match(
        yield* budgetLine(agentOf("directorate_auditor"), s),
        /file surviving candidates now and hand off/u
      );
      assert.match(
        yield* budgetLine(agentOf("directorate_compliance"), s),
        /finish the entry in hand/u
      );
      assert.match(
        yield* budgetLine(agentOf("directorate_liaison"), s),
        /call directorate_report/u
      );
      assert.doesNotMatch(
        yield* budgetLine(agentOf("directorate_auditor"), s),
        /directorate_report/u
      );
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("the budget footer uses the caller's role, defaults to the Liaison, and leaves reported text alone", () =>
  runPromise(
    Effect.gen(function* footer() {
      const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      yield* TestClock.setTime(DateTime.toEpochMillis(at));

      const open = bareSeal({ createdAt: at, deadline: at });
      const reported = Seal.make({ ...open, reportedAt: at });

      const auditor = Actor.make({
        agent: "directorate_auditor",
        session: SessionIdSchema.make("ses_lead"),
      });

      const unknown = Actor.make({ ...auditor, agent: "build" });

      assert.match(
        (yield* withBudgetFooter(open, "body", auditor)).content,
        /^body\n\n.*LOCKED: file final candidates or notes and stop$/su
      );
      const liaison = yield* withBudgetFooter(open, "body");

      assert.match(
        liaison.content,
        /^body\n\n.*LOCKED: <Containment\/Window> expired — call directorate_report now$/su
      );
      assert.deepEqual(yield* withBudgetFooter(open, "body", unknown), liaison);
      assert.deepEqual(yield* withBudgetFooter(reported, "body", auditor), {
        content: "body",
      });
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("interruption counts at creation, strictly after resume, and always when halted", () => {
  const createdAt = DateTime.makeUnsafe(10);
  const resumedAt = DateTime.makeUnsafe(20);
  const review = { createdAt };
  const resumed = { createdAt, resumedAt };
  const id = SessionMessage.ID.make("msg_interrupted");

  const interruptedAt = (created: DateTime.Utc) =>
    SessionMessage.Idle.make({
      id,
      outcome: "interrupted",
      time: { created },
      type: "idle",
    });

  const before = DateTime.makeUnsafe(9);
  const after = DateTime.makeUnsafe(21);

  assert.equal(interruptedReview(review, [interruptedAt(before)]), false);
  assert.equal(interruptedReview(review, [interruptedAt(createdAt)]), true);
  assert.equal(interruptedReview(resumed, [interruptedAt(createdAt)]), false);
  assert.equal(interruptedReview(resumed, [interruptedAt(resumedAt)]), false);
  assert.equal(interruptedReview(resumed, [interruptedAt(after)]), true);
  assert.equal(interruptedReview({ ...resumed, halted: true }, []), true);
});

test("Review output codecs retain exact finite epochs and decoded records", () => {
  const seal = bareSeal({});
  const version = StoreVersion.make({ commit: null, ledger: null, seal: null });
  const decode = Schema.decodeUnknownSync(protocol.TransactedSchema);
  const isResult = Schema.is(protocol.TransactedSchema);

  for (const at of [-0, 17.5, Number.MAX_VALUE, -Number.MIN_VALUE]) {
    const fields = { at, outcome: "revised", seal, version };
    const result = decode(fields);

    assert.ok(Object.is(result.at, at), "epoch stays exact");
    assert.equal(result.seal, seal);
    assert.equal(result.version, version);
    assert.equal(
      isResult({ ...fields, seal: { ...seal } }),
      false,
      "plain seal data is not a decoded Seal instance"
    );
  }

  assert.equal(
    isResult({ at: Infinity, outcome: "revised", seal, version }),
    false
  );
  assert.equal(
    Schema.is(protocol.SettingsOutputSchema)({ frozen: true, line: undefined }),
    true
  );
  assert.equal(
    Schema.is(protocol.SettingsOutputSchema)({
      frozen: false,
      line: "unreadable",
    }),
    true
  );
  assert.equal(
    Schema.is(protocol.SettingsOutputSchema)({ frozen: true, line: null }),
    false
  );
});
