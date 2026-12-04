import { test } from "bun:test";
// Re-checks and closing: carried findings and receipts, assume-unchanged diffs, worktree signatures, and closing a seal.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import type { Plugin } from "@opencode/plugin/effect";
import { Deferred, Effect, Fiber, Layer } from "effect";

import { Dispatch } from "../../src/feature/dispatch/lifecycle.ts";
import {
  EntryIdSchema,
  Ledger,
  Note,
  Verdict,
} from "../../src/feature/ledger/entry.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { Host } from "../../src/platform/host.ts";
import { hostLocationKey } from "../../src/platform/platform.ts";
import { Records } from "../../src/records/records.ts";
import { readable } from "../../src/seal/content.ts";
import { coverageSummary } from "../../src/seal/coverage.ts";
import { currentFingerprint } from "../../src/seal/ends.ts";
import { Seal } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { SessionMarkers } from "../../src/seal/sessions.ts";
import { history } from "../../src/seal/views.ts";
import { bindings } from "../../src/workflow/review/binding.ts";
import {
  BindingIntent,
  bindingIntents,
} from "../../src/workflow/review/binding/intent.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { recheckSeal } from "../capture-fixtures.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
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
} from "../review-support.ts";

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
