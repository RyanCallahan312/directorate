import { test } from "bun:test";
// Stage 0: formalizing the intent brief from what was stated and gathered, and the Adaptive Confidence Gate's rules.
import assert from "node:assert/strict";

import { IntentBrief, IntentClaim } from "../src/review/brief.ts";
import {
  adaptiveGate,
  formalize,
  referencedPaths,
  Stage0Context,
} from "../src/review/intent-stage.ts";
import type { Stage0Request } from "../src/review/intent-stage.ts";

const HEAD = "1234567890abcdef1234567890abcdef12345678";
const BASE = "abcdef0123456789abcdef0123456789abcdef01";
const FIX = "fedcba9876543210fedcba9876543210fedcba98";

const context = (
  over: Partial<Parameters<typeof Stage0Context.make>[0]> = {}
) =>
  Stage0Context.make({
    baseSha: BASE,
    changedFiles: 2,
    changedLines: 40,
    commits: [
      { sha: HEAD, subject: "Guard the division" },
      { sha: FIX, subject: "Fix the cache race" },
    ],
    headSha: HEAD,
    paths: ["src/a.ts", "src/b.ts"],
    subsystems: [{ lines: 40, path: "src" }],
    ...over,
  });

const request = (over: Partial<Stage0Request> = {}): Stage0Request => ({
  explicitBar: false,
  ...over,
});

const kinds = (gate: ReturnType<typeof adaptiveGate>) =>
  gate?.conflicts.map((c) => c.kind) ?? [];

const gateFor = (r: Stage0Request, ctx = context()) =>
  adaptiveGate(formalize(r, ctx), ctx, r);

test("[case:intent-gate-clean] a request whose target, goal, and diff align proceeds with no pause", () => {
  assert.equal(
    gateFor(
      request({
        stated: {
          goal: "Is the division guarded?",
          in_scope: ["src/a.ts"],
          request: `Review the division guard in ${HEAD.slice(0, 7)} and the fix ${FIX.slice(0, 9)}.`,
        },
      })
    ),
    undefined
  );

  assert.equal(
    gateFor(request()),
    undefined,
    "an unstated request has nothing to contradict"
  );
});

test("[case:intent-gate-sha] a named commit outside the sealed range pauses the review", () => {
  const gate = gateFor(
    request({
      stated: { request: "Please recheck fix SHA 38f6517 for the race." },
    })
  );

  assert.deepEqual(
    kinds(gate),
    ["sha-mismatch"],
    "[assert:sha-flagged] the missing commit is a conflict"
  );
  assert.match(
    gate?.conflicts[0]?.detail ?? "",
    /38f6517.*sealed head \(1234567890ab\).*2 commits/u
  );
  assert.ok(gate?.awaiting);

  assert.equal(
    gateFor(
      request({ stated: { request: "Please recheck fix SHA 38f6517." } }),
      context({ commits: undefined })
    ),
    undefined,
    "history unread within the deadline proves no mismatch"
  );

  assert.equal(
    gateFor(request({ stated: { request: "deadbeef facade cafebabe" } })),
    undefined,
    "hex words without a digit are not commits"
  );

  assert.deepEqual(
    kinds(gateFor(request({ stated: { expected_target: "commit 9f8e7d6" } }))),
    ["sha-mismatch"],
    "an expected target naming a missing commit conflicts too"
  );
});

test("[case:intent-gate-scope] requested scope the change never touches, or a large subsystem it never mentions, pauses the review", () => {
  assert.deepEqual(
    kinds(gateFor(request({ stated: { in_scope: ["src/billing/"] } }))),
    ["untouched-scope"]
  );

  assert.equal(
    gateFor(request({ stated: { in_scope: ["the API surface", "./src"] } })),
    undefined,
    "prose scope is not checked as a path; a touched directory matches"
  );

  const widened = context({
    changedLines: 610,
    paths: ["src/a.ts", "services/billing/ledger.ts"],
    subsystems: [
      { lines: 600, path: "services/billing" },
      { lines: 10, path: "src" },
    ],
  });

  assert.deepEqual(
    kinds(gateFor(request({ stated: { in_scope: ["src/a.ts"] } }), widened)),
    ["unmentioned-subsystem"]
  );

  assert.equal(
    gateFor(
      request({
        stated: { goal: "Check billing rounding", in_scope: ["src/a.ts"] },
      }),
      widened
    ),
    undefined,
    "a subsystem the request mentions is not unmentioned"
  );

  assert.equal(
    gateFor(request({ stated: { goal: "Check rounding" } }), widened),
    undefined,
    "without a stated scope there is no scope to widen"
  );
});

test("[case:intent-gate-bar] a large change with no bar pauses; a mode or a risk appetite is a bar", () => {
  const large = context({ changedFiles: 80, changedLines: 2500 });

  assert.deepEqual(kinds(gateFor(request(), large)), ["missing-bar"]);
  assert.equal(gateFor(request({ explicitBar: true }), large), undefined);

  assert.equal(
    gateFor(request({ stated: { risk_appetite: "blocking only" } }), large),
    undefined
  );

  assert.equal(gateFor(request(), context({ changedLines: 1999 })), undefined);
});

test("[case:intent-formalize] formalize: stated claims stand; inferred ones fill gaps from commits or the PR and never cross a stated exclusion", () => {
  const ctx = context({
    subsystems: [
      { lines: 30, path: "src/generated" },
      { lines: 10, path: "src/cache" },
    ],
  });

  const inferred = formalize(request(), ctx);
  assert.equal(inferred?.goal.text, "Guard the division; Fix the cache race");
  assert.equal(inferred?.goal.userStated, false);
  assert.deepEqual(
    inferred?.inScope.map((c) => c.tagged),
    ["src/generated (inferred)", "src/cache (inferred)"]
  );

  const excluded = formalize(
    request({
      stated: {
        exclusions: ["generated client code"],
        request: "Follow docs/plans/cache.md and SPEC.md; skip generated code.",
      },
    }),
    ctx
  );

  assert.deepEqual(
    excluded?.inScope.map((c) => c.text),
    ["src/cache"],
    "[assert:exclusion-holds] inferred scope skips the excluded subsystem"
  );
  assert.deepEqual(excluded?.explicitExclusions, [
    IntentClaim.stated("generated client code"),
  ]);
  assert.equal(excluded?.goal.userStated, false);
  assert.deepEqual(excluded?.references, ["docs/plans/cache.md", "SPEC.md"]);

  const stated = formalize(
    request({
      question: "Is the cache safe?",
      stated: { in_scope: ["src/cache"] },
    }),
    ctx
  );

  assert.deepEqual(stated?.goal, IntentClaim.stated("Is the cache safe?"));
  assert.deepEqual(stated?.inScope, [IntentClaim.stated("src/cache")]);

  const pr = formalize(
    request(),
    context({ commits: [], pullRequest: "PR #12: Harden the cache" })
  );

  assert.deepEqual(pr?.goal, IntentClaim.inferred("PR #12: Harden the cache"));

  const many = formalize(
    request(),
    context({
      commits: ["a1", "b2", "c3", "d4"].map((sha) => ({
        sha,
        subject: `s${sha}`,
      })),
    })
  );

  assert.equal(many?.goal.text, "sa1; sb2; sc3 (and 1 more commits)");
  assert.equal(formalize(request(), context({ commits: [] })), undefined);
});

test("formalize: a re-check carries the earlier brief and replaces only the fields it restates", () => {
  const carried = IntentBrief.make({
    explicitExclusions: [IntentClaim.stated("docs")],
    goal: IntentClaim.stated("Did the fix land?"),
    inScope: [IntentClaim.stated("src/a.ts")],
    unverifiableExternal: [],
  });

  assert.deepEqual(
    formalize(request({ carried, question: "ignored" }), context()),
    carried
  );

  const restated = formalize(
    request({ carried, stated: { goal: "New goal", request: "38f6517?" } }),
    context()
  );

  assert.equal(restated?.goal.text, "New goal");
  assert.deepEqual(restated?.explicitExclusions, carried.explicitExclusions);
  assert.deepEqual(restated?.inScope, carried.inScope);
});

test("a re-check gates only what its own request states, not claims carried from the earlier review", () => {
  const carried = IntentBrief.make({
    explicitExclusions: [],
    expectedTarget: IntentClaim.stated("commit 9f8e7d6"),
    goal: IntentClaim.stated("Is billing safe?"),
    inScope: [IntentClaim.stated("services/billing")],
    unverifiableExternal: [],
  });

  assert.equal(
    gateFor(request({ carried, explicitBar: true })),
    undefined,
    "the earlier review's scope and target are not re-litigated"
  );

  assert.deepEqual(
    kinds(
      gateFor(
        request({
          carried,
          explicitBar: true,
          stated: { request: "Recheck the fix in 38f6517." },
        })
      )
    ),
    ["sha-mismatch"]
  );

  assert.deepEqual(
    kinds(
      gateFor(
        request({
          carried,
          explicitBar: true,
          stated: { in_scope: ["services/payments"] },
        })
      )
    ),
    ["untouched-scope"]
  );
});

test("referencedPaths finds plan and spec documents the request names", () => {
  assert.deepEqual(
    referencedPaths(
      "See `docs/plan.md`, (SPEC.rst) and notes.txt; not src/a.ts or a.md/b."
    ),
    ["docs/plan.md", "SPEC.rst", "notes.txt"]
  );
});
