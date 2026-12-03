// Questions and re-checks: failed Auditor questions, carried findings and receipts, budgets, and closing a seal.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import type { Plugin } from "@opencode/plugin/effect";
import { DateTime, Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";

import type { Actor } from "../src/feature/agents/agent.ts";
import { agentOf, budgetLine } from "../src/feature/agents/agent.ts";
import {
  Dispatch,
  followUpPrompt,
  mayBeFollowUp,
} from "../src/feature/dispatch/lifecycle.ts";
import type { TerminalStatus } from "../src/feature/dispatch/lifecycle.ts";
import { failedDispatches } from "../src/feature/dispatch/obligations.ts";
import { decide, verdictError } from "../src/feature/ledger/decide.ts";
import {
  Carried,
  Entry,
  EntryIdSchema,
  Ledger,
  Note,
  Verdict,
} from "../src/feature/ledger/entry.ts";
import { assess } from "../src/feature/report/directive.ts";
import { renderReport } from "../src/feature/report/render.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { Host } from "../src/platform/host.ts";
import { hostLocationKey } from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import { readable } from "../src/seal/content.ts";
import { coverageSummary } from "../src/seal/coverage.ts";
import { currentFingerprint } from "../src/seal/ends.ts";
import { Seal } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { SessionMarkers } from "../src/seal/sessions.ts";
import { history } from "../src/seal/views.ts";
import { bindings } from "../src/workflow/review/binding.ts";
import {
  BindingIntent,
  bindingIntents,
} from "../src/workflow/review/binding/intent.ts";
import { reviewLayer } from "../src/workflow/review/bureau.ts";
import { budget, Window } from "../src/workflow/review/window.ts";
import { bareSeal, emptyLedger, recheckSeal } from "./fixtures.ts";
import { runPromise } from "./logs.ts";
import {
  MATH,
  T0,
  at,
  confirmedBy,
  diffFile,
  entry,
  g,
  lead,
  loadLedger,
  loadSeal,
  local,
  present,
  readFileSync,
  recordedBy,
  refuter,
  regions,
  repo,
  run,
  store,
  write,
} from "./review-support.ts";

test("only a subsequent successful retry clears a failed question", async () => {
  const seal = await local(repo());

  const fields = {
    agent: "directorate_auditor",
    call: CallIdSchema.make("first"),
    prompt: "question: same",
    startedAt: T0,
  } as const;

  const first = new Dispatch({ ...fields, status: "completed" });

  const failed = new Dispatch({
    ...fields,
    call: CallIdSchema.make("failed"),
    prompt: "question: same\ncheck the guard",
    status: "failed",
  });

  const reviewed = Seal.make({
    ...seal,
    children: [first, failed],
    regions: [],
  });

  assert.deepEqual(failedDispatches(reviewed, emptyLedger), [failed]);
  assert.equal(assess(reviewed, emptyLedger, {}, "normal").status, "partial");
  assert.equal(
    assess(
      Seal.make({
        ...reviewed,
        children: [
          ...reviewed.children,
          new Dispatch({
            ...fields,
            call: CallIdSchema.make("retry"),
            status: "completed",
          }),
        ],
      }),
      emptyLedger,
      {},
      "normal"
    ).status,
    "complete"
  );
});

/** A ledger whose only note is the lead's answer `text`. */
const answered = (text: string) =>
  Ledger.make({
    entries: [],
    notes: [Note.make({ at: T0, by: lead, kind: "answered" as const, text })],
  });

test("the Liaison's answer settles a twice-failed Auditor question", async () => {
  const seal = await local(repo());

  const failed = new Dispatch({
    agent: "directorate_auditor",
    call: CallIdSchema.make("failed"),
    prompt: "seal: x\nquestion: same\ncheck the guard",
    startedAt: T0,
    status: "failed",
  });

  const reviewed = Seal.make({ ...seal, children: [failed], regions: [] });

  assert.deepEqual(failedDispatches(reviewed, answered("other")), [failed]);

  const a = assess(reviewed, answered("question: same"), {}, "normal");
  assert.equal(a.status, "complete");
  assert.ok(a.reasons.every((r) => !/unanswered/u.test(r)));
  assert.doesNotMatch(
    renderReport({
      ledger: answered("same"),
      reasons: a.reasons,
      seal: reviewed,
      status: a.status,
    }),
    /did not complete|Unanswered|Outside Containment/u
  );
});

test("re-check: carries an Auditor question the earlier review never answered", async () => {
  const sealed = await local(repo());

  const run1 = {
    agent: "directorate_auditor",
    call: CallIdSchema.make("a1"),
    prompt: "seal: x\nquestion: is div ever called with 0?",
    startedAt: T0,
  } as const;

  const prior = Seal.make({
    ...regions(sealed, () => ({ ownerRead: true, readBy: ["owner"] })),
    children: [
      new Dispatch({ ...run1, status: "failed" }),
      new Dispatch({
        ...run1,
        call: CallIdSchema.make("a2"),
        status: "failed",
      }),
      new Dispatch({
        ...run1,
        call: CallIdSchema.make("s1"),
        prompt: "seal: x\nquestion: still running",
        status: "running",
      }),
      new Dispatch({
        ...run1,
        agent: "directorate_compliance",
        call: CallIdSchema.make("c1"),
        prompt: "seal: x\nentries: [F9]",
        status: "failed",
      }),
    ],
    reportedAt: T0,
  });

  const r = await run(
    recheckSeal({
      ledger: emptyLedger,
      owner: lead,
      prior,
    })
  );

  assert.deepEqual(r.files, []);
  assert.deepEqual(coverageSummary(r.seal).unread, []);
  assert.deepEqual(r.unanswered, [
    "still running",
    "is div ever called with 0?",
  ]);

  const settled = await run(
    recheckSeal({
      ledger: Ledger.make({
        entries: [],
        notes: [
          Note.make({
            at: T0,
            by: lead,
            kind: "answered",
            text: "is div ever called with 0?",
          }),
        ],
      }),
      owner: lead,
      prior,
    })
  );

  assert.deepEqual(settled.unanswered, ["still running"]);
});

test("a failed Compliance batch is answered once narrowed retries decide every entry on it", async () => {
  const seal = await local(repo());

  const batch = (call: string, ids: string, status: TerminalStatus) =>
    new Dispatch({
      agent: "directorate_compliance",
      call: CallIdSchema.make(call),
      prompt: `seal: ${seal.id}\nentries: [${ids}]`,
      startedAt: T0,
      status,
    });

  const reviewed = Seal.make({
    ...seal,
    children: [
      batch("batch", "F1, F2", "failed"),
      batch("first", "F1", "completed"),
      batch("second", "F2", "completed"),
    ],
    regions: [],
  });

  const confirmed = { status: "confirmed" } as const;

  assert.deepEqual(
    failedDispatches(
      reviewed,
      Ledger.make({
        entries: [entry("F1", confirmed), entry("F2")],
        notes: [],
      })
    ),
    [reviewed.children[0]]
  );
  assert.equal(
    assess(
      reviewed,
      Ledger.make({
        entries: [entry("F1", confirmed), entry("F2", confirmed)],
        notes: [],
      }),
      {},
      "normal"
    ).status,
    "complete"
  );
});

// ---------- budget, report ----------
test("budget: drain is at least 20% and up to 6 minutes; lock at deadline", async () => {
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

test("re-check: identical chunks carry only their own read receipts", async () => {
  const dir = repo();
  write(dir, "repeated.txt", "repeat\n".repeat(1199));
  const sealed = await local(dir);
  assert.equal(sealed.regions.length, 3);

  const prior = Seal.make({
    ...regions(sealed, (_, i) =>
      i < 2 ? { ownerRead: true, readBy: ["owner"] } : {}
    ),
    reportedAt: T0,
  });

  const next = await run(
    recheckSeal({
      ledger: emptyLedger,
      owner: lead,
      prior,
    })
  );

  assert.deepEqual(
    coverageSummary(next.seal).unread.map((r) => r.id),
    ["R3"]
  );
});

test("re-check: keeps the base and unchanged reads, carries verified findings and leads, reopens what the fixes touched", async () => {
  const dir = repo({
    "src/math.ts": MATH,
    "src/other.ts": "export const other = 1\n",
  });

  write(dir, "src/math.ts", `${MATH}export const z = 1\n`);
  write(dir, "src/other.ts", "export const other = 2\n");
  const sealed = await local(dir);

  const ledger: Ledger = Ledger.make({
    entries: [
      entry("F1", {
        severity: "important",
        status: "confirmed",
        verdicts: [confirmedBy(refuter, ["src/math.ts:2"])],
      }),
      entry("F2", {
        anchor: at("src/other.ts", 1),
        evidence: ["src/other.ts:1"],
        quote: "export const other = 2",
        severity: "important",
        status: "confirmed",
        verdicts: [confirmedBy(refuter, ["src/other.ts:1"])],
      }),
      entry("F3", { status: "refuted" }),
      entry("F4"),
      entry("F5", {
        status: "duplicate",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/math.ts:2"],
            of: EntryIdSchema.make("F1"),
            rationale: "",
            verdict: "duplicate",
          }),
        ],
      }),
    ],
    notes: [
      Note.make({
        at: T0,
        by: lead,
        kind: "unanswered",
        text: "is div ever called with 0?",
      }),
    ],
  });

  const prior = Seal.make({
    ...regions(sealed, () => ({ ownerRead: true, readBy: ["owner"] })),
    reportedAt: T0,
  });

  await run(store.pipe(Effect.flatMap((st) => st.saveBoth(prior, ledger))));

  await assert.rejects(
    run(recheckSeal({ ledger, owner: lead, prior: sealed })),
    /has not been reported/u
  );

  // The fix touches math.ts only, and everything is committed: the base stays where the earlier review had it.
  write(dir, "src/math.ts", `${MATH}export const z = 2\n`);
  g(dir, "add", "-A");
  g(dir, "commit", "-qm", "fix");
  const r = await run(recheckSeal({ ledger, owner: lead, prior }));

  assert.equal(r.seal.recheckOf, sealed.id);
  assert.notEqual(r.seal.id, sealed.id);
  assert.equal(
    r.seal.baseSha,
    sealed.baseSha,
    "committing the fixes is not a new change"
  );
  assert.match(
    await run(history(r.seal, { kind: "log" })),
    /\bfix\b/u,
    "a worktree re-check records the current HEAD"
  );
  assert.equal(r.seal.panel, undefined);
  assert.deepEqual(r.files, ["src/math.ts"]);
  const byFile = (f: string) => r.seal.regions.filter((x) => x.file === f);
  assert.ok(
    byFile("src/other.ts").every((x) => x.ownerRead),
    "unchanged regions keep their reads"
  );
  assert.ok(
    byFile("src/math.ts").every((x) => !x.ownerRead),
    "changed regions are read again"
  );

  // F3 (refuted) and F5 (a duplicate of a confirmed finding) do not carry; the rest are renumbered.
  assert.deepEqual(
    r.ledger.entries.map((e) => [
      e.id,
      e.carried?.id,
      e.carried?.status,
      e.status,
    ]),
    [
      ["F1", "F1", "confirmed", "open"],
      ["F2", "F2", "confirmed", "confirmed"],
      ["F3", "F4", "unverified", "open"],
    ]
  );
  assert.deepEqual(r.reopened, ["F1", "F3"]);
  assert.deepEqual(r.kept, ["F2"]);
  assert.match(
    r.ledger.entries[0]?.staleReason ?? "",
    /changed since .*src\/math\.ts/u
  );
  assert.equal(
    present(r.ledger.entries[0]).verdicts.length,
    0,
    "a reopened finding's verdicts move to its history"
  );
  assert.deepEqual(r.unanswered, ["is div ever called with 0?"]);
  assert.deepEqual(r.ledger.notes, []);

  const recheckOfResult = await run(loadSeal(r.seal.id));
  assert.equal(recheckOfResult.recheckOf, sealed.id);
  const entriesResult = await run(loadLedger(r.seal.id));
  assert.equal(entriesResult.entries.length, 3);
  const reportedAtResult = await run(loadSeal(sealed.id));
  assert.ok(reportedAtResult.reportedAt, "the earlier seal stays reported");
});

test("re-check: reopens a confirmed finding whose verdict cites an installed dependency", async () => {
  const dir = repo({ ".gitignore": "node_modules/\n", "src/math.ts": MATH });
  write(dir, "src/math.ts", `${MATH}export const z = 1\n`);
  write(dir, "node_modules/lib/index.js", "module.exports = 1\n");
  const sealed = await local(dir);

  const ledger: Ledger = Ledger.make({
    entries: [
      entry("F1", {
        severity: "important",
        status: "confirmed",
        verdicts: [confirmedBy(refuter, ["node_modules/lib/index.js:1"])],
      }),
      entry("F2", {
        severity: "important",
        status: "confirmed",
        verdicts: [confirmedBy(refuter, ["src/math.ts:2"])],
      }),
    ],
    notes: [],
  });

  const prior = Seal.make({ ...sealed, reportedAt: T0 });
  await run(store.pipe(Effect.flatMap((st) => st.saveBoth(prior, ledger))));

  // Only the installed dependency changes: Git sees nothing.
  write(dir, "node_modules/lib/index.js", "module.exports = 2\n");
  const r = await run(recheckSeal({ ledger, owner: lead, prior }));

  assert.deepEqual(r.files, []);
  assert.deepEqual(r.reopened, ["F1"]);
  assert.deepEqual(r.kept, ["F2"]);
  assert.match(
    r.ledger.entries[0]?.staleReason ?? "",
    /installed dependencies .*node_modules\/lib\/index\.js/u
  );
});

test("re-check verdicts: only carried entries resolve, only Compliance decides carried verified findings, nobody resolves their own", () => {
  const verified = entry("F1", {
    carried: Carried.make({
      id: EntryIdSchema.make("F7"),
      status: "confirmed",
    }),
  });

  const unverified = entry("F2", {
    carried: Carried.make({
      id: EntryIdSchema.make("F8"),
      status: "unverified",
    }),
  });

  const own = entry("F3", {
    carried: Carried.make({
      id: EntryIdSchema.make("F9"),
      status: "unverified",
    }),
    raisedBy: lead,
  });

  const fresh = entry("F4");

  const ledger: Ledger = Ledger.make({
    entries: [verified, unverified, own, fresh],
    notes: [],
  });

  const v = (
    e: Entry,
    by: Actor,
    verdict: Verdict["verdict"],
    evidence = ["a:1"]
  ) => verdictError(e, by, { evidence, verdict }, ledger);

  assert.match(v(fresh, refuter, "resolved") ?? "", /new in this review/u);
  assert.match(
    v(verified, lead, "resolved") ?? "",
    /route it to directorate_compliance/u
  );
  assert.match(
    v(verified, lead, "refuted") ?? "",
    /route it to directorate_compliance/u,
    "the lead cannot drop a verified finding"
  );
  assert.equal(v(verified, refuter, "resolved"), undefined);
  assert.equal(v(verified, refuter, "confirmed"), undefined);
  assert.match(
    v(verified, refuter, "resolved", []) ?? "",
    /lines that fix it/u
  );
  assert.equal(
    v(unverified, lead, "resolved"),
    undefined,
    "minor unverified leads by others follow the usual rules"
  );
  assert.match(
    v(own, lead, "resolved") ?? "",
    /different session must resolve/u
  );
  assert.equal(
    v(own, lead, "refuted"),
    undefined,
    "an unverified lead of one's own may still be withdrawn"
  );
});

test("resolving an entry reopens its duplicates", () => {
  const F1 = entry("F1", {
    carried: Carried.make({
      id: EntryIdSchema.make("F1"),
      status: "confirmed",
    }),
  });

  const F2 = entry("F2", {
    status: "duplicate",
    verdicts: [
      Verdict.make({
        at: T0,
        by: refuter,
        evidence: ["a:1"],
        of: EntryIdSchema.make("F1"),
        rationale: "",
        verdict: "duplicate",
      }),
    ],
  });

  const { ledger, reopened } = decide(
    Ledger.make({ entries: [F1, F2], notes: [] }),
    Entry.make({ ...F1, status: "resolved" })
  );

  assert.deepEqual(reopened, ["F2"]);
  assert.match(present(ledger.entries[1]).staleReason ?? "", /was resolved/u);
});

test("re-check Directive: names the earlier seal, marks findings still present or new, and lists what was resolved", () => {
  const earlier = SealIdSchema.make("directorate-20260101000000-aaaaaa");

  const seal = bareSeal({
    createdAt: T0,
    deadline: T0,
    id: SealIdSchema.make("directorate-20260101000000-bbbbbb"),
    recheckOf: earlier,
  });

  const still = entry("F1", {
    carried: Carried.make({
      id: EntryIdSchema.make("F3"),
      status: "confirmed",
    }),
    severity: "important",
    status: "confirmed",
    title: "still broken",
    verdicts: [confirmedBy(refuter, ["src/math.ts:2"])],
  });

  const fresh = entry("F2", {
    status: "confirmed",
    title: "introduced by the fix",
    verdicts: [
      Verdict.make({
        ...confirmedBy(refuter, ["src/math.ts:2"]),
        severity: "minor",
      }),
    ],
  });

  const fixed = entry("F3", {
    carried: Carried.make({
      id: EntryIdSchema.make("F5"),
      status: "confirmed",
    }),
    status: "resolved",
    title: "was broken",
    verdicts: [
      Verdict.make({
        at: T0,
        by: refuter,
        evidence: ["src/math.ts:1"],
        rationale: "guarded now",
        verdict: "resolved",
      }),
    ],
  });

  const render = (
    entries: Entry[],
    status: Parameters<typeof renderReport>[0]["status"] = "complete"
  ) =>
    renderReport({
      ledger: Ledger.make({ entries, notes: [] }),
      reasons: [],
      seal,
      status,
    });

  const md = render([still, fresh, fixed]);
  assert.match(md, new RegExp(`re-check of \`${earlier}\``, "u"));
  assert.match(md, /2 verified, 1 resolved, 0 refuted/u);
  assert.match(
    md,
    new RegExp(
      `still broken\\*\\* .* · still present \\(F3 in \`${earlier}\`\\)`,
      "u"
    )
  );
  assert.match(md, /introduced by the fix\*\* .* · new$/mu);
  assert.match(
    md,
    new RegExp(
      `### Resolved Since \`${earlier}\`\\n- was broken — was \`src/math\\.ts:2\` \\(minor, F5\\); resolved by directorate_compliance: guarded now \`src/math\\.ts:1\``,
      "u"
    )
  );
  assert.match(
    render([fixed]),
    /<Approved\/Tolerated> — Prior Findings Resolved/u
  );
  assert.match(
    render([Entry.make({ ...still, status: "open", verdicts: [] })], "partial"),
    new RegExp(`verified as F3 in \`${earlier}\`, not re-checked`, "u")
  );
});

test("follow-up prefilter: a generated follow-up prompt passes, ordinary input does not", () => {
  assert.ok(
    mayBeFollowUp(
      followUpPrompt({ call: CallIdSchema.make("c1"), prompt: "check F2" })
    )
  );
  assert.ok(!mayBeFollowUp("check F2"));
  assert.ok(!mayBeFollowUp("[Directorate follow-up: c1]"));
});

test("a staged-only change to an assume-unchanged file whose working copy is back at the base is not in the sealed diff", async () => {
  const dir = repo({ "src/a.ts": "committed\n", "src/b.ts": "same\n" });
  write(dir, "src/a.ts", "staged\n");
  g(dir, "add", "src/a.ts");
  write(dir, "src/a.ts", "committed\n");
  g(dir, "update-index", "--assume-unchanged", "src/a.ts");
  assert.match(g(dir, "diff", "HEAD"), /^\+staged$/mu, "git diffs the index");
  const seal = await local(dir);
  const patch = readFileSync(await run(diffFile(seal)), "utf-8");

  assert.doesNotMatch(patch, /staged/u);
  assert.ok(seal.files.every((f) => f.path !== "src/a.ts"));
  assert.ok(seal.regions.every((r) => r.file !== "src/a.ts"));
  const read = await run(readable(seal, "src/a.ts"));
  assert.equal(read.content, "committed\n");
  const current = await run(currentFingerprint(seal));
  assert.equal(current.fingerprint, seal.fingerprint);
});

test("worktree signatures keep their stored form: deleted, withheld, and mode with the sha256 of the bytes", async () => {
  const dir = repo({ "src/a.ts": "original\n", "src/b.ts": "same\n" });
  write(dir, ".gitignore", "src/a.ts\n");
  g(dir, "add", ".gitignore");
  g(dir, "commit", "-qm", "ignore");
  g(dir, "rm", "--cached", "-q", "src/a.ts");
  write(dir, "src/b.ts", "edited\n");
  write(dir, ".env", "TOKEN=1\n");
  const seal = await local(dir);
  const edited = createHash("sha256").update("edited\n").digest("hex");

  assert.deepEqual(seal.sigs, {
    ".env": "withheld",
    "src/a.ts": "deleted",
    "src/b.ts": `file:${edited}`,
  });
});

test("closing a reported seal keeps the record of a review its Liaison started while a child was being stopped", async () => {
  // Host session ids, which the instruction entries validate.
  const LEAD = SessionIdSchema.make("ses_lead");
  const recorded = new Map<string, Map<string, string>>();
  const stopping = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();
  const removed = Deferred.makeUnsafe<true>();

  // SAFETY: SessionMarkers' reads and close touch only instruction entries and interrupts.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: "/test" },
    session: {
      get: () => Effect.undefined,
      instructions: {
        entry: {
          list: ({ sessionID }: { sessionID: string }) =>
            Effect.sync(() =>
              [...(recorded.get(sessionID) ?? [])].map(([key, value]) => ({
                key,
                value,
              }))
            ),
          put: (e: { key: string; sessionID: string; value: string }) =>
            Effect.sync(() => {
              const map = recorded.get(e.sessionID) ?? new Map();
              recorded.set(e.sessionID, map.set(e.key, e.value));
            }),
          remove: (e: { key: string; sessionID: string }) =>
            Effect.sync(() => recorded.get(e.sessionID)?.delete(e.key)).pipe(
              Effect.andThen(Deferred.succeed(removed, true)),
              Effect.asVoid
            ),
        },
      },
      interrupt: () =>
        Deferred.succeed(stopping, true).pipe(
          Effect.andThen(Deferred.await(release))
        ),
    },
  });

  const reported = bareSeal({
    children: [
      new Dispatch({
        agent: "directorate_auditor",
        call: CallIdSchema.make("a1"),
        prompt: "question: q",
        session: SessionIdSchema.make("ses_kid"),
        startedAt: T0,
        status: "running",
      }),
    ],
    id: SealIdSchema.make("directorate-20260101000000-aaaaaa"),
    ownerSession: LEAD,
    reportedAt: T0,
  });

  const next = bareSeal({
    id: SealIdSchema.make("directorate-20260101000100-bbbbbb"),
    ownerSession: LEAD,
  });

  const [kept, cleared] = await run(
    Effect.gen(function* closeRace() {
      const sessionMarkers = yield* SessionMarkers;
      const records = yield* Records;
      const pending = yield* bindingIntents;

      const binding = yield* bindings(
        () => Effect.void,
        () => Effect.void
      );

      // The old activation left this durable marker; all writes during the race go through Binding.
      recorded.set(
        LEAD,
        new Map([
          [
            "directorate-seal",
            `Active Directorate containment seal ${reported.id}`,
          ],
        ])
      );

      const closing = yield* Effect.forkChild(sessionMarkers.close(reported));
      yield* Deferred.await(stopping);
      yield* records.create(next.id, records.saveBoth(next, emptyLedger));
      yield* pending.save(
        BindingIntent.make({
          kind: "repair",
          link: "none",
          location: hostLocationKey(host.location),
          proposed: next.id,
          session: LEAD,
          version: 1,
        })
      );
      yield* binding.repairPendingIntents;
      yield* Deferred.succeed(release, true);
      yield* Fiber.join(closing);
      const afterRace = yield* recordedBy(LEAD);

      yield* sessionMarkers.close(next);
      yield* Deferred.await(removed);

      return [afterRace, yield* recordedBy(LEAD)] as const;
    }).pipe(
      Effect.provide(Layer.fresh(reviewLayer)),
      Effect.provideService(Host, host)
    )
  );

  assert.equal(kept, next.id, "a reloaded plugin still finds the new review");
  assert.equal(cleared, undefined);
});
