import { test } from "bun:test";
import assert from "node:assert/strict";

import { Struct, Cause, DateTime, Effect, Exit, Schema } from "effect";
import { TestClock } from "effect/testing";

import { Actor, agentOf, budgetLine } from "../../src/agents/agent.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { StoreVersion } from "../../src/records/records.ts";
import * as protocol from "../../src/review/protocol.ts";
import {
  InvalidRequest,
  recheckFlag,
  reviewRequest,
} from "../../src/review/request.ts";
import { budget, Window } from "../../src/review/window.ts";
import { Seal } from "../../src/seal/record.ts";
import { withBudgetFooter } from "../../src/seal/sessions.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise } from "../logs.ts";

const SEAL = "directorate-20261126120000-abc123";

test("recheckFlag reads a leading --recheck, with or without a seal", () => {
  for (const name of [`--plan --recheck ${SEAL}`, `--recheck ${SEAL} --plan`]) {
    assert.deepEqual(recheckFlag(name), { plan: true, rest: "", seal: SEAL });
  }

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

test("Review asks for profile and panel on a bare request and honors a leading scope", async () => {
  const literal = "  review --scope local and explain why \n";
  assert.match(await runPromise(reviewRequest("  ")), /use the question tool/u);
  const unscoped = await runPromise(reviewRequest(literal));

  assert.ok(unscoped.includes(literal));

  const scoped = await runPromise(
    reviewRequest(" \n--scope=local audit auth  ")
  );

  assert.match(scoped, /<user_request>\naudit auth\n<\/user_request>/u);
  assert.match(scoped, /"scope":"local"/u);
  assert.doesNotMatch(scoped, /use the question tool/u);

  const exit = await runPromise(Effect.exit(reviewRequest("--scope unknown")));

  assert.ok(Exit.isFailure(exit));
  assert.equal(exit.cause.reasons.length, 1, Cause.pretty(exit.cause));
  const [reason] = exit.cause.reasons;

  assert.ok(
    reason &&
      Cause.isFailReason(reason) &&
      Schema.is(InvalidRequest)(reason.error),
    Cause.pretty(exit.cause)
  );

  assert.match(
    reason.error.message,
    /Use --scope branch, .*--scope unstaged, --scope committed, or a configured scope name\./u
  );
});

test("review selection flags compose, stay ahead of prose, and fail closed on malformed or conflicting constraints", async () => {
  const prompt = await runPromise(
    reviewRequest(
      '--plan --path "client app" --since-last-review --path=lib --exclude generated --exclude "client app/dist" check migration'
    )
  );

  assert.match(prompt, /"target":\{"kind":"since"\}/u);
  assert.match(prompt, /"paths":\["client app","lib"\]/u);
  assert.match(prompt, /"exclude":\["generated","client app\/dist"\]/u);
  assert.match(prompt, /"plan":true/u);
  assert.match(prompt, /<user_request>\ncheck migration\n/u);
  assert.doesNotMatch(prompt, /use the question tool/u);

  const selected = await runPromise(
    reviewRequest("--scope api --profile hotfix", () =>
      Effect.succeed({ profiles: ["hotfix"], scopes: ["api"] })
    )
  );

  assert.match(selected, /"profile":"hotfix"/u);
  assert.match(selected, /"scope":"api"/u);

  const invalid = [
    "--plan=true",
    "--plan --plan",
    "--plan --scope local --recheck",
    "--profile",
    "--profile one --profile two",
    "--profile missing",
    "--profile standard --recheck",
    "--scope staged --scope local",
    "--since-last-review --scope branch",
    "--scope staged --include-untracked",
    "--path ../outside",
    "--path --scope local",
    "--exclude /abs",
    "--exclude .",
    "--path 'open string",
    "--scope branch --recheck",
  ];

  await runPromise(
    Effect.forEach(
      invalid,
      (request) =>
        Effect.flip(reviewRequest(request)).pipe(
          Effect.tap((error) =>
            Effect.sync(() => {
              assert.ok(Schema.is(InvalidRequest)(error), request);
            })
          )
        ),
      { concurrency: "unbounded" }
    )
  );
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

test("the budget footer uses the caller's role, defaults to the Liaison, and leaves reported text alone", async () => {
  await runPromise(
    Effect.gen(function* footer() {
      const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      yield* TestClock.setTime(DateTime.toEpochMillis(at));

      const open = bareSeal({ createdAt: at, deadline: at });
      const reported = Seal.make(Struct.assign(open, { reportedAt: at }));

      const auditor = Actor.make({
        agent: "directorate_auditor",
        session: SessionIdSchema.make("ses_lead"),
      });

      const unknown = Actor.make(
        Struct.assign(auditor, { agent: "build" } as const)
      );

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
  );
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
      isResult({ ...fields, seal: Struct.assign(seal, {}) }),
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
