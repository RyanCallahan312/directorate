import { describe, test } from "bun:test";
// Stage 0: formalizing the intent brief from what was stated and gathered, and the Adaptive Confidence Gate's rules.
import assert from "node:assert/strict";

import { Struct, DateTime, Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";

import { GitCommands, GitFailed } from "../src/platform/git/command.ts";
import { sealSummary } from "../src/review/binding/summary.ts";
import {
  IntentBrief,
  IntentClaim,
  IntentConflict,
  IntentGate,
  ReviewProposal,
} from "../src/review/brief.ts";
import {
  adaptiveGate,
  formalize,
  HistorySchema,
  intentStage,
  referencedPaths,
  Stage0Context,
  STAGE0_TIMEOUT,
} from "../src/review/intent-stage.ts";
import type { Stage0Request } from "../src/review/intent-stage.ts";
import { FileEntry, Region } from "../src/seal/region.ts";
import { Target } from "../src/seal/target.ts";
import { bareSeal } from "./fixtures.ts";
import { sleepWitness } from "./sync.ts";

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
    headSha: HEAD,
    history: HistorySchema.cases.Complete.make({
      commits: [
        { sha: HEAD, subject: "Guard the division" },
        { sha: FIX, subject: "Fix the cache race" },
      ],
    }),
    paths: ["src/a.ts", "src/b.ts"],
    subsystems: [{ lines: 40, path: "src" }],
    ...over,
  });

/** The brief's text as `seal.json` stores it. */
const stored = (brief: IntentBrief | undefined) =>
  brief && Schema.encodeSync(Schema.fromJsonString(IntentBrief))(brief);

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
  assert.ok(gate?.awaiting === true);

  assert.equal(
    gateFor(
      request({ stated: { request: "Please recheck fix SHA 38f6517." } }),
      context({ history: HistorySchema.cases.Unavailable.make({}) })
    ),
    undefined,
    "history unread within the deadline proves no mismatch"
  );

  assert.equal(
    gateFor(
      request({ stated: { request: "Please recheck fix SHA 38f6517." } }),
      context({
        history: HistorySchema.cases.Partial.make({
          commits: [{ sha: HEAD, subject: "Guard the division" }],
        }),
      })
    ),
    undefined,
    "[assert:partial-history-proves-no-absence] a commit older than the history read may still be in the range"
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
      focus: "Is the cache safe?",
      stated: { in_scope: ["src/cache"] },
    }),
    ctx
  );

  assert.deepEqual(stated?.goal, IntentClaim.stated("Is the cache safe?"));
  assert.deepEqual(stated?.inScope, [IntentClaim.stated("src/cache")]);

  const pr = formalize(
    request(),
    context({
      history: HistorySchema.cases.Complete.make({ commits: [] }),
      pullRequest: "PR #12: Harden the cache",
    })
  );

  assert.deepEqual(pr?.goal, IntentClaim.inferred("PR #12: Harden the cache"));

  const many = formalize(
    request(),
    context({
      history: HistorySchema.cases.Complete.make({
        commits: ["a1", "b2", "c3", "d4"].map((sha) => ({
          sha,
          subject: `s${sha}`,
        })),
      }),
    })
  );

  assert.equal(many?.goal.text, "sa1; sb2; sc3 (and 1 more commits)");
  assert.equal(
    formalize(
      request(),
      context({ history: HistorySchema.cases.Complete.make({ commits: [] }) })
    ),
    undefined
  );
});

describe("formalize on a re-check", () => {
  const carried = IntentBrief.make({
    explicitExclusions: [IntentClaim.stated("docs")],
    goal: IntentClaim.stated("Did the fix land?"),
    inScope: [IntentClaim.stated("src/a.ts")],
    unverifiableExternal: [],
  });

  test("nothing restated carries the earlier brief as stored", () => {
    const brief = formalize(request({ carried }), context());

    assert.equal(
      stored(brief),
      JSON.stringify({
        explicitExclusions: [{ provenance: "user-stated", text: "docs" }],
        goal: { provenance: "user-stated", text: "Did the fix land?" },
        inScope: [{ provenance: "user-stated", text: "src/a.ts" }],
        unverifiableExternal: [],
      })
    );
  });

  test("a restated goal replaces only the goal", () => {
    const brief = formalize(
      request({
        carried,
        stated: {
          goal: "Did the fix stop the division by zero?",
          request: "38f6517?",
        },
      }),
      context()
    );

    assert.equal(
      stored(brief),
      JSON.stringify({
        explicitExclusions: [{ provenance: "user-stated", text: "docs" }],
        goal: {
          provenance: "user-stated",
          text: "Did the fix stop the division by zero?",
        },
        inScope: [{ provenance: "user-stated", text: "src/a.ts" }],
        unverifiableExternal: [],
      })
    );
  });

  test("restated exclusions replace the carried ones and keep the rest", () => {
    const brief = formalize(
      request({
        carried,
        stated: { exclusions: ["tests"], risk_appetite: "blocking only" },
      }),
      context()
    );

    assert.equal(
      stored(brief),
      JSON.stringify({
        explicitExclusions: [{ provenance: "user-stated", text: "tests" }],
        goal: { provenance: "user-stated", text: "Did the fix land?" },
        inScope: [{ provenance: "user-stated", text: "src/a.ts" }],
        riskAppetite: { provenance: "user-stated", text: "blocking only" },
        unverifiableExternal: [],
      })
    );
  });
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

describe("the missing-bar bound", () => {
  test("exactly 2,000 changed lines is large", () => {
    assert.deepEqual(
      kinds(gateFor(request(), context({ changedLines: 2000 }))),
      ["missing-bar"]
    );
  });

  test("exactly 60 changed files is large", () => {
    assert.deepEqual(kinds(gateFor(request(), context({ changedFiles: 60 }))), [
      "missing-bar",
    ]);
  });

  test("59 changed files is not", () => {
    assert.equal(gateFor(request(), context({ changedFiles: 59 })), undefined);
  });
});

describe("the requester's focus", () => {
  const bare = context({
    history: HistorySchema.cases.Complete.make({ commits: [] }),
  });

  test("a focus with nothing else stated is the goal", () => {
    assert.deepEqual(
      formalize(request({ focus: " the API " }), bare),
      IntentBrief.make({
        explicitExclusions: [],
        goal: IntentClaim.stated("the API"),
        inScope: [IntentClaim.inferred("src")],
        unverifiableExternal: [],
      })
    );
  });

  test("[case:intent-focus-kept] a focus beside a stated goal is kept as a stated area to cover", () => {
    assert.deepEqual(
      formalize(
        request({
          focus: "concurrency",
          stated: { goal: "Is the cache safe?", in_scope: ["src/cache"] },
        }),
        bare
      ),
      IntentBrief.make({
        expectedTarget: undefined,
        explicitExclusions: [],
        goal: IntentClaim.stated("Is the cache safe?"),
        inScope: [
          IntentClaim.stated("src/cache"),
          IntentClaim.stated("concurrency"),
        ],
        riskAppetite: undefined,
        unverifiableExternal: [],
      }),
      "[assert:focus-beside-goal] both statements reach the brief"
    );
  });

  test("a focus equal to the stated goal is not repeated", () => {
    assert.deepEqual(
      formalize(
        request({
          focus: "Is the cache safe?",
          stated: { goal: "Is the cache safe?" },
        }),
        bare
      ),
      IntentBrief.make({
        expectedTarget: undefined,
        explicitExclusions: [],
        goal: IntentClaim.stated("Is the cache safe?"),
        inScope: [IntentClaim.inferred("src")],
        riskAppetite: undefined,
        unverifiableExternal: [],
      })
    );
  });

  test("a re-check's new focus reaches the carried brief", () => {
    const carried = IntentBrief.make({
      explicitExclusions: [IntentClaim.stated("docs")],
      goal: IntentClaim.stated("Did the fix land?"),
      inScope: [IntentClaim.stated("src/a.ts")],
      unverifiableExternal: [],
    });

    assert.deepEqual(
      formalize(request({ carried, focus: "the retry path" }), context()),
      IntentBrief.make({
        explicitExclusions: [IntentClaim.stated("docs")],
        goal: IntentClaim.stated("Did the fix land?"),
        inScope: [
          IntentClaim.stated("src/a.ts"),
          IntentClaim.stated("the retry path"),
        ],
        unverifiableExternal: [],
      }),
      "[assert:recheck-focus-carried] the workers see the focus the Directive reads back"
    );
  });

  test("a re-check's new focus replaces a carried goal Stage 0 inferred", () => {
    const carried = IntentBrief.make({
      explicitExclusions: [],
      goal: IntentClaim.inferred("Guard the division"),
      inScope: [IntentClaim.inferred("src")],
      unverifiableExternal: [],
    });

    assert.deepEqual(
      formalize(request({ carried, focus: "the retry path" }), context()),
      IntentBrief.make({
        explicitExclusions: [],
        goal: IntentClaim.stated("the retry path"),
        inScope: [IntentClaim.inferred("src")],
        unverifiableExternal: [],
      })
    );
  });
});

const RANGE_BASE = "b".repeat(40);
const RANGE_HEAD = "a".repeat(40);
const OUTSIDE = "d0".repeat(20);
const commitSha = (n: number) => `c${n.toString(16).padStart(39, "0")}`;

/** A range of `count` commits, newest first, as `git log --format=%H%x09%s` prints them. */
const range = (count: number) =>
  Array.from(
    { length: count },
    (_, i) => `${commitSha(i + 1)}\tcommit ${i + 1}`
  );

/** A Git port whose `log` honours `--max-count` over the given range. */
const gitWith = (log: (limit: number) => Effect.Effect<string, GitFailed>) =>
  Layer.mock(GitCommands, {
    run: (_repo: string, args: readonly string[]) =>
      log(
        Number(
          args.find((a) => a.startsWith("--max-count="))?.split("=")[1] ??
            Infinity
        )
      ),
  });

const listing = (count: number) =>
  gitWith((limit) =>
    Effect.succeed(`${range(count).slice(0, limit).join("\n")}\n`)
  );

const sealed = bareSeal({ baseSha: RANGE_BASE, headSha: RANGE_HEAD });

const naming = (sha: string): Stage0Request => ({
  explicitBar: true,
  stated: { request: `Re-check the fix in ${sha}.` },
});

const stageWith = async (layer: Layer.Layer<GitCommands>, sha: string) =>
  await Effect.runPromise(
    intentStage(sealed, naming(sha)).pipe(
      Effect.map((s) => ({ brief: s.brief, intentGate: s.intentGate })),
      Effect.provide(Layer.merge(layer, TestClock.layer()))
    )
  );

const firstSubjects = "commit 1; commit 2; commit 3";

describe("intentStage through the Git port", () => {
  test("a stated scope naming an unchanged file of a whole-file target is touched", async () => {
    const whole = bareSeal({
      baseSha: RANGE_BASE,
      files: [
        FileEntry.make({
          added: 0,
          path: "docs/guide.md",
          removed: 0,
          status: "unchanged",
        }),
        FileEntry.make({
          added: 3,
          path: "src/a.ts",
          removed: 1,
          status: "modified",
        }),
      ],
      headSha: RANGE_HEAD,
    });

    const staged = await Effect.runPromise(
      intentStage(whole, {
        explicitBar: true,
        stated: { in_scope: ["docs/guide.md"] },
      }).pipe(Effect.provide(listing(1)))
    );

    assert.equal(staged.intentGate, undefined);
  });

  test("exactly 200 commits are the whole range: a commit outside it conflicts", async () => {
    assert.deepEqual(await stageWith(listing(200), OUTSIDE), {
      brief: IntentBrief.make({
        explicitExclusions: [],
        goal: IntentClaim.inferred(`${firstSubjects} (and 197 more commits)`),
        inScope: [],
        unverifiableExternal: [],
      }),
      intentGate: IntentGate.make({
        proposal: ReviewProposal.make({
          proposedAt: DateTime.makeUnsafe(0),
          inheritedBase: false,
          requestedRef: undefined,
        }),
        conflicts: [
          IntentConflict.make({
            detail: `The request names commit ${OUTSIDE}, which is neither the sealed head (aaaaaaaaaaaa) nor among the 200 commits in the sealed range.`,
            kind: "sha-mismatch",
          }),
        ],
      }),
    });
  });

  test("exactly 200 commits include the oldest: naming it is no conflict", async () => {
    const staged = await stageWith(listing(200), commitSha(200));

    assert.equal(staged.intentGate, undefined);
  });

  test("[case:intent-history-partial] 201 commits are a partial history: a commit past the 200 read is no conflict", async () => {
    assert.deepEqual(
      await stageWith(listing(201), commitSha(201)),
      {
        brief: IntentBrief.make({
          explicitExclusions: [],
          goal: IntentClaim.inferred(
            `${firstSubjects} (from the 200 newest of more than 200 commits)`
          ),
          inScope: [],
          unverifiableExternal: [],
        }),
        intentGate: undefined,
      },
      "[assert:partial-range-no-conflict] a truncated log never establishes absence"
    );
  });

  test("Git failing leaves the history unavailable: no conflict and no inferred goal", async () => {
    assert.deepEqual(
      await stageWith(
        gitWith(() =>
          Effect.fail(new GitFailed({ message: "git log failed: boom" }))
        ),
        OUTSIDE
      ),
      { brief: undefined, intentGate: undefined }
    );
  });

  test("Git past the Stage 0 deadline leaves the history unavailable", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* deadline() {
        const sleeps = yield* sleepWitness();

        const staged = yield* Effect.forkChild(
          sleeps.provide(intentStage(sealed, naming(OUTSIDE)))
        );

        yield* sleeps.awaitArmed(STAGE0_TIMEOUT);
        yield* TestClock.adjust(STAGE0_TIMEOUT);

        const s = yield* Fiber.join(staged);

        return { brief: s.brief, intentGate: s.intentGate };
      }).pipe(
        Effect.provide(
          Layer.merge(
            gitWith(() => Effect.never),
            TestClock.layer()
          )
        )
      )
    );

    assert.deepEqual(outcome, { brief: undefined, intentGate: undefined });
  });
});

const changed = (lines: number) => ({
  files: [
    FileEntry.make({
      added: lines,
      path: "src/a.ts",
      removed: 0,
      status: "modified",
    }),
  ],
  regions: [
    Region.make({
      file: "src/a.ts",
      id: "R1",
      newEnd: lines,
      newStart: 1,
      patchEnd: 0,
      patchStart: 0,
      readBy: [],
    }),
  ],
});

/** The default `DIRECTORATE_MAP_DISTILL_LINES`. */
const DISTILL_LINES = 1500;

const lines = (text: string, pattern: RegExp) =>
  text.split("\n").filter((line) => pattern.test(line));

const paused = IntentGate.make({
  conflicts: [IntentConflict.make({ detail: "d", kind: "missing-bar" })],
});

describe("the seal result's next steps", () => {
  test("a panel the intent check paused is convened only after the requester confirms", () => {
    assert.deepEqual(
      lines(
        sealSummary(
          bareSeal({
            ...changed(10),
            intentGate: paused,
            panel: ["openai/a", "openai/b"],
          }),
          DISTILL_LINES
        ),
        /^Directorate Seats/u
      ),
      [
        "Directorate Seats (2): a, b. Convene them once the requester confirms the brief with directorate_intent: until then every dispatch is refused.",
      ]
    );
  });

  test("an open panel is convened now", () => {
    assert.deepEqual(
      lines(
        sealSummary(
          bareSeal({ ...changed(10), panel: ["openai/a", "openai/b"] }),
          DISTILL_LINES
        ),
        /^Directorate Seats/u
      ),
      [
        "Directorate Seats (2): a, b. Convene 2 directorate_seat subagents now, in one turn, without a model: The Directorate assigns each launch the next open seat's model.",
      ]
    );
  });

  test("a change of exactly 1,500 lines is read first with directorate_diff", () => {
    assert.deepEqual(
      lines(sealSummary(bareSeal(changed(1500)), DISTILL_LINES), /^Next:/u),
      [
        "Next: read every region with directorate_diff (call it with only the seal to get the next unread chunk).",
      ]
    );
  });

  test("a change of 1,501 lines is mapped first", () => {
    assert.deepEqual(
      lines(sealSummary(bareSeal(changed(1501)), DISTILL_LINES), /^Next:/u),
      [
        "Next: call directorate_map with the seal (a 1501-line change), then read every region with directorate_diff (call it with only the seal to get the next unread chunk).",
      ]
    );
  });

  test("a repository review of 1,501 whole-file lines is mapped first", () => {
    const whole = changed(1501);

    const seal = bareSeal({
      files: whole.files.map((f) =>
        FileEntry.make(Struct.assign(f, { status: "unchanged" } as const))
      ),
      regions: whole.regions,
      target: Target.make({ kind: "paths" }),
    });

    assert.deepEqual(lines(sealSummary(seal, DISTILL_LINES), /^Next:/u), [
      "Next: call directorate_map with the seal (a 1501-line read), then read every region with directorate_diff (call it with only the seal to get the next unread chunk).",
    ]);
  });
});
