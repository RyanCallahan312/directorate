import { describe, test } from "bun:test";
// The intent brief: what the requester stated, frozen at sealing, and appended read-only to every worker assignment.
import assert from "node:assert/strict";

import { Result, Schema } from "effect";

import { Directive } from "../../src/report/directive.ts";
import {
  BRIEF_HEADING,
  IntentBrief,
  IntentClaim,
  statedBrief,
  withFocus,
} from "../../src/review/brief.ts";
import { runScoped } from "../effect-test.ts";
import { emptyLedger, bareSeal } from "../fixtures.ts";
import { harness, present, repo, sealOf, settled } from "../harness.ts";
import type { ToolBeforeEvent } from "../harness.ts";
import { add, readSealJson } from "../plugin-support.ts";

const intent = {
  exclusions: ["generated client code"],
  expected_target: "the cache refactor on this branch",
  external: ["JIRA-123 acceptance criteria"],
  goal: "Is the cache safe under concurrent writers?",
  in_scope: ["src/a.ts division"],
  risk_appetite: "only blocking issues",
};

const keyFields = [
  intent.goal,
  ...intent.in_scope,
  ...intent.exclusions,
  intent.risk_appetite,
];

describe("statedBrief", () => {
  test("nothing stated", () => {
    assert.equal(statedBrief(undefined), undefined);
  });

  test("only blank text", () => {
    assert.equal(statedBrief({ goal: " ", in_scope: ["  "] }), undefined);
  });

  test("every field stated, with a repeated exclusion", () => {
    assert.deepEqual(
      statedBrief({
        ...intent,
        exclusions: [" generated client code", "generated client code"],
      }),
      IntentBrief.make({
        expectedTarget: IntentClaim.stated(intent.expected_target),
        explicitExclusions: [IntentClaim.stated("generated client code")],
        goal: IntentClaim.stated(intent.goal),
        inScope: [IntentClaim.stated("src/a.ts division")],
        riskAppetite: IntentClaim.stated(intent.risk_appetite),
        unverifiableExternal: ["JIRA-123 acceptance criteria"],
      })
    );
  });

  test("an exclusion with no goal", () => {
    assert.deepEqual(
      statedBrief({ exclusions: ["docs"] }),
      IntentBrief.make({
        expectedTarget: undefined,
        explicitExclusions: [IntentClaim.stated("docs")],
        goal: IntentClaim.inferred("Find defects the sealed change introduces"),
        inScope: [],
        riskAppetite: undefined,
        unverifiableExternal: [],
      })
    );
  });
});

describe("withFocus", () => {
  const goal = IntentBrief.make({
    explicitExclusions: [],
    goal: IntentClaim.stated("Is the cache safe?"),
    inScope: [IntentClaim.stated("src/cache")],
    unverifiableExternal: [],
  });

  test("a blank focus", () => {
    assert.equal(withFocus(undefined, "  "), undefined);
  });

  test("a focus with no brief", () => {
    assert.deepEqual(
      withFocus(undefined, "  the API  "),
      IntentBrief.make({
        explicitExclusions: [],
        goal: IntentClaim.stated("the API"),
        inScope: [],
        unverifiableExternal: [],
      })
    );
  });

  test("a focus beside a stated goal", () => {
    assert.deepEqual(
      withFocus(goal, "concurrency"),
      IntentBrief.make({
        ...goal,
        inScope: [
          IntentClaim.stated("src/cache"),
          IntentClaim.stated("concurrency"),
        ],
      })
    );
  });

  test("a focus the brief already states", () => {
    assert.equal(withFocus(goal, "src/cache"), goal);
  });

  test("a focus over an inferred goal", () => {
    assert.deepEqual(
      withFocus(
        IntentBrief.make({ ...goal, goal: IntentClaim.inferred("Guard it") }),
        "concurrency"
      ),
      IntentBrief.make({ ...goal, goal: IntentClaim.stated("concurrency") })
    );
  });
});

test("an intent claim needs text and a known provenance", () => {
  const decode = Schema.decodeUnknownResult(IntentClaim);
  assert.ok(Result.isFailure(decode({ provenance: "user-stated", text: " " })));
  assert.ok(Result.isFailure(decode({ provenance: "guessed", text: "x" })));
  assert.ok(Result.isSuccess(decode({ provenance: "inferred", text: "x" })));
});

test("the Directive reads the brief back, marking inferred claims", () => {
  const brief = IntentBrief.make({
    explicitExclusions: [IntentClaim.stated("generated client code")],
    goal: IntentClaim.stated(intent.goal),
    inScope: [IntentClaim.inferred("cache invalidation")],
    riskAppetite: IntentClaim.stated(intent.risk_appetite),
    unverifiableExternal: [],
  });

  const md = Directive.make({ reasons: [], status: "complete" }).markdown({
    ledger: emptyLedger,
    seal: bareSeal({ brief, question: intent.goal }),
  });

  assert.match(
    md,
    /^Intent: Is the cache safe under concurrent writers\? · in scope: cache invalidation \(inferred\) · excluded: generated client code · risk appetite: only blocking issues$/mu
  );
  assert.doesNotMatch(
    md,
    /^Focus:/mu,
    "a focus equal to the goal is not repeated"
  );

  const legacy = Directive.make({ reasons: [], status: "complete" }).markdown({
    ledger: emptyLedger,
    seal: bareSeal({ question: "the API" }),
  });

  assert.match(legacy, /^Focus: the API$/mu);
  assert.doesNotMatch(legacy, /^Intent:/mu);

  const focused = Directive.make({ reasons: [], status: "complete" }).markdown({
    ledger: emptyLedger,
    seal: bareSeal({
      brief: withFocus(brief, "concurrency"),
      question: "concurrency",
    }),
  });

  assert.doesNotMatch(
    focused,
    /^Focus:/mu,
    "a focus the brief carries as a scope claim is read back once"
  );
});

test("[case:intent-brief-broadcast] every Auditor, Seat, and Compliance launch receives the frozen brief verbatim and no peer entries", async () => {
  const { S, call, hooks } = await harness(repo());

  const sealed = await call("directorate_seal", {
    intent,
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);
  assert.ok(
    sealed.content.includes(BRIEF_HEADING),
    "the Liaison sees the brief"
  );

  for (const field of keyFields) {
    assert.ok(sealed.content.includes(field), `the seal reads back ${field}`);
  }

  const stored = await runScoped(readSealJson(seal));
  assert.equal(present(stored.brief).goal.text, intent.goal);

  const peer = await call(
    "directorate_ledger_add",
    add(seal, { title: "Peer-only division finding" }),
    "directorate_auditor",
    "peer"
  );

  assert.match(peer.content, /F1/u);
  await settled();

  const launch = async (id: string, agent: string, prompt: string) => {
    const event: ToolBeforeEvent = {
      agent: "directorate_liaison",
      id,
      input: { agent, description: agent, prompt },
      sessionID: S("lead"),
      tool: "subagent",
    };

    await present(hooks["tool.execute.before"])(event);

    return String(present(event.input?.["prompt"]));
  };

  const prompts = [
    await launch(
      "c-auditor",
      "directorate_auditor",
      `seal: ${seal}\nmode: default\nlens: correctness\nquestion: Is y ever zero?`
    ),
    await launch(
      "c-seat",
      "directorate_seat",
      `seal: ${seal}\nmode: default\nquestion: none`
    ),
    await launch(
      "c-compliance",
      "directorate_compliance",
      `seal: ${seal}\nmode: default\nentries: F1`
    ),
  ];

  for (const prompt of prompts) {
    assert.ok(
      prompt.startsWith(`seal: ${seal}\n`),
      "the assignment comes first"
    );
    assert.ok(
      prompt.includes(BRIEF_HEADING),
      "[assert:brief-reaches-worker] the assignment carries the brief"
    );

    for (const field of keyFields) {
      assert.ok(
        prompt.includes(field),
        `[assert:brief-reaches-worker] the assignment carries ${field}`
      );
    }

    assert.doesNotMatch(
      prompt,
      /Peer-only division finding|Division by zero/u,
      "[assert:brief-hides-peers] no peer entry reaches an assignment"
    );
  }

  const stub = await runScoped(readSealJson(seal));
  assert.deepEqual(
    stub.children.map((c) => c.prompt.includes(BRIEF_HEADING)),
    [false, false, false],
    "the recorded assignment stays the Liaison's own"
  );
});

test("a review sealed without an intent leaves assignments as the Liaison wrote them", async () => {
  const { S, call, hooks } = await harness(repo());
  const sealed = await call("directorate_seal", { target: { kind: "local" } });
  assert.ok(!sealed.content.includes(BRIEF_HEADING));
  const prompt = `seal: ${sealOf(sealed.content)}\nlens: correctness\nquestion: q`;

  const event: ToolBeforeEvent = {
    agent: "directorate_liaison",
    id: "c1",
    input: { agent: "directorate_auditor", description: "a", prompt },
    sessionID: S("lead"),
    tool: "subagent",
  };

  await present(hooks["tool.execute.before"])(event);
  assert.equal(event.input?.["prompt"], prompt);
});

/** The coverage gate pushes back once on the unread regions; the second call files the Directive. */
const fileDirective = async (
  call: Awaited<ReturnType<typeof harness>>["call"],
  seal: string
) => {
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Coverage\)/u
  );
  await call("directorate_report", { approach: "ok", seal });
};

test("a re-check carries the earlier brief, replacing only the intent fields it restates", async () => {
  const { call } = await harness(repo());

  const first = await call("directorate_seal", {
    intent,
    target: { kind: "local" },
  });

  const earlier = sealOf(first.content);
  await fileDirective(call, earlier);
  const carried = await call("directorate_seal", { recheck: earlier });
  const recheck = sealOf(carried.content);

  for (const field of keyFields) {
    assert.ok(carried.content.includes(field), `the re-check carries ${field}`);
  }

  const [before, after] = await Promise.all([
    runScoped(readSealJson(earlier)),
    runScoped(readSealJson(recheck)),
  ]);

  assert.deepEqual(after.brief, before.brief);
  await fileDirective(call, recheck);

  const restated = await call("directorate_seal", {
    intent: { goal: "Did the fix stop the division by zero?" },
    recheck,
  });

  const replaced = await runScoped(readSealJson(sealOf(restated.content)));
  const brief = present(replaced.brief);
  assert.equal(brief.goal.text, "Did the fix stop the division by zero?");
  assert.deepEqual(
    brief.explicitExclusions.map((c) => c.text),
    intent.exclusions,
    "fields the re-check does not restate carry over"
  );
});
