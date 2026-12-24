import { describe, test } from "bun:test";
// The intent brief: what the requester stated, frozen at sealing, and appended read-only to every worker assignment.
import assert from "node:assert/strict";

import {
  Struct,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Result,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { Directive } from "../../src/report/directive.ts";
import {
  BRIEF_HEADING,
  IntentBrief,
  IntentClaim,
  statedBrief,
  withFocus,
} from "../../src/review/brief.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { openReview } from "../../src/seal/seal.ts";
import {
  loadPlugin,
  makeHost,
  newSession,
} from "../dispatch-property-support.ts";
import { runScoped } from "../effect-test.ts";
import { emptyLedger, bareSeal } from "../fixtures.ts";
import { harness, present, repo, sealOf, settled } from "../harness.ts";
import type { ToolBeforeEvent } from "../harness.ts";
import { runPromise } from "../logs.ts";
import { memoryFileSystemLayer } from "../memory-fs.ts";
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
      IntentBrief.make(
        Struct.assign(goal, {
          inScope: [
            IntentClaim.stated("src/cache"),
            IntentClaim.stated("concurrency"),
          ],
        })
      )
    );
  });

  test("a focus the brief already states", () => {
    assert.equal(withFocus(goal, "src/cache"), goal);
  });

  test("a focus over an inferred goal", () => {
    assert.deepEqual(
      withFocus(
        IntentBrief.make(
          Struct.assign(goal, { goal: IntentClaim.inferred("Guard it") })
        ),
        "concurrency"
      ),
      IntentBrief.make(
        Struct.assign(goal, { goal: IntentClaim.stated("concurrency") })
      )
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

    return present(event.input?.prompt);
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

const LEAD = SessionIdSchema.make("ses_brief-lead");
const SEAL = SealIdSchema.make("directorate-20261201100000-b0b0b0");
const START = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");

test("a review sealed without an intent leaves assignments as the Liaison wrote them", async () => {
  await runPromise(
    Effect.gen(function* briefless() {
      yield* TestClock.setTime(DateTime.toEpochMillis(START));
      const fs = yield* FileSystem.FileSystem;
      const host = yield* makeHost;
      host.sessions.set(LEAD, newSession("directorate_liaison"));
      const state = yield* fs.makeTempDirectoryScoped();
      const plugin = yield* loadPlugin(host, state);

      yield* plugin.provide(
        openReview(
          SEAL,
          Effect.succeed({
            ledger: emptyLedger,
            out: undefined,
            seal: bareSeal({
              budgetMinutes: 60,
              createdAt: START,
              deadline: DateTime.add(START, { hours: 1 }),
              id: SEAL,
              ownerSession: LEAD,
            }),
          })
        )
      );
      yield* plugin.record(LEAD, SEAL);

      const prompt = `seal: ${SEAL}\nlens: correctness\nquestion: q`;

      const launch = {
        agent: "directorate_liaison",
        codemode: false,
        id: CallIdSchema.make("c1"),
        input: { agent: "directorate_auditor", description: "a", prompt },
        sessionID: LEAD,
        tool: "subagent",
      };

      yield* host.hook("execute.before", launch);

      assert.equal(launch.input.prompt, prompt);
      assert.deepEqual(
        (yield* plugin.load(SEAL)).children.map((c) => c.prompt),
        [prompt],
        "the launch was admitted and recorded as written"
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(TestClock.layer(), memoryFileSystemLayer))
    )
  );
});
