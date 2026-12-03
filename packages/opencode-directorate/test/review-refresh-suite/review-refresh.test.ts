// Freshness and refresh: drift, re-captured generations, reopened findings, withheld secrets, and door commands.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

import { DateTime, Deferred, Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";

import { Ledger, Verdict } from "../../src/feature/ledger/entry.ts";
import { assess } from "../../src/feature/report/directive.ts";
import { finalize } from "../../src/feature/report/filing.ts";
import { Records, ReportPublication } from "../../src/records/records.ts";
import { checkQuote, readable, sealedFile } from "../../src/seal/content.ts";
import { BackgroundWrite } from "../../src/seal/door.ts";
import { currentFingerprint } from "../../src/seal/ends.ts";
import { changesSinceSeal } from "../../src/seal/seal.ts";
import { ReviewDoor } from "../../src/seal/sessions.ts";
import {
  grepSealed,
  history,
  listFiles,
  renderRegions,
} from "../../src/seal/views.ts";
import { refreshSeal } from "../../src/workflow/review/lifecycle.ts";
import { createSeal, emptyLedger } from "../fixtures.ts";
import {
  MATH,
  T0,
  at,
  diffFile,
  doorWrite,
  entry,
  g,
  join,
  lead,
  leadOf,
  loadSeal,
  local,
  makeExecutable,
  mkdirSync,
  present,
  readFileSync,
  refuter,
  regions,
  repo,
  rmSync,
  run,
  stageLink,
  state,
  store,
  unlinkSync,
  windows,
  withBureau,
  withGh,
  write,
  writeFileSync,
} from "../review-support.ts";

// ---------- freshness and refresh ----------
test("freshness: committing the reviewed change is not drift; a real edit is; withheld files count by name, never by content", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}export const z = 1\n`);
  const seal = await local(dir);
  g(dir, "add", "-A");
  const fingerprintResult5 = await run(currentFingerprint(seal));
  assert.equal(fingerprintResult5.fingerprint, seal.fingerprint, "staging");
  g(dir, "commit", "-qm", "wip");
  const fingerprintResult6 = await run(currentFingerprint(seal));
  assert.equal(fingerprintResult6.fingerprint, seal.fingerprint, "committing");
  write(dir, ".env", "X=1\n");
  const withSecret = await run(currentFingerprint(seal));
  assert.notEqual(
    withSecret.fingerprint,
    seal.fingerprint,
    "adding a withheld file after the seal is drift"
  );
  const secret = await run(changesSinceSeal(seal, withSecret));
  assert.deepEqual(secret.listed, [".env"]);
  write(dir, ".env", "X=2\n");
  const rewritten = await run(currentFingerprint(seal));
  assert.equal(
    rewritten.fingerprint,
    withSecret.fingerprint,
    "secret files are not read, even for hashing"
  );

  const refreshed = await run(
    refreshSeal(seal, emptyLedger).pipe(Effect.map((r) => r.seal))
  );

  assert.equal(refreshed.sigs?.[".env"], "withheld");
  assert.match(
    assess(
      regions(refreshed, () => ({ ownerRead: true })),
      emptyLedger,
      {},
      "normal"
    ).reasons.join(","),
    /secret-like file was withheld/u
  );
  rmSync(join(dir, ".env"));
  const removed = await run(currentFingerprint(seal));
  assert.equal(
    removed.fingerprint,
    seal.fingerprint,
    "removing it again restores the sealed state"
  );
  write(dir, "package-lock.json", '{"v":3}\n');
  const fingerprintResult8 = await run(currentFingerprint(seal));
  assert.notEqual(
    fingerprintResult8.fingerprint,
    seal.fingerprint,
    "a lockfile bump after the seal is drift"
  );
  write(dir, "package-lock.json", "{}\n");
  write(dir, "src/math.ts", "changed\n");
  const fingerprintResult9 = await run(currentFingerprint(seal));
  assert.notEqual(fingerprintResult9.fingerprint, seal.fingerprint);
});

test("worktree refresh: new generation, @@-aligned regions, removed '--' lines intact, reopen on verifier evidence", async () => {
  const dir = repo({
    "q.sql": "select 1;\n-- keep me\n-- drop me\n",
    "src/gone.ts": "x\n",
    "src/guard.ts": "export const ok = true\n",
    "src/math.ts": MATH,
  });

  write(dir, "src/math.ts", `${MATH}export const z = 1\n`);
  write(dir, "q.sql", "select 2;\n-- keep me\n-- drop me\n");
  const seal = await local(dir);

  const ledger: Ledger = Ledger.make({
    entries: [
      entry("F1", {
        evidence: ["src/math.ts:4"],
        status: "confirmed",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/math.ts:2"],
            rationale: "",
            verdict: "confirmed",
          }),
        ],
      }),
      entry("F2", {
        anchor: at("src/zzz.ts", 1),
        evidence: ["src/other.ts:1"],
        status: "confirmed",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/guard.ts:1"],
            rationale: "",
            verdict: "confirmed",
          }),
        ],
      }),
    ],
    notes: [],
  });

  write(dir, "src/guard.ts", "export const ok = false\n");
  write(dir, "q.sql", "select 2;\n-- keep me\n");
  unlinkSync(join(dir, "src/gone.ts"));

  // refreshSeal re-captures; the door saves what it hands back.
  const r = await run(
    refreshSeal(seal, ledger).pipe(
      Effect.tap((next) =>
        store.pipe(Effect.flatMap((st) => st.saveBoth(next.seal, next.ledger)))
      )
    )
  );

  assert.deepEqual(r.files.toSorted(), [
    "q.sql",
    "src/gone.ts",
    "src/guard.ts",
  ]);
  assert.deepEqual(
    r.reopened,
    ["F2"],
    "verifier evidence in guard.ts reopens F2"
  );
  assert.equal(r.seal.gen, 1);
  assert.ok(r.seal.deleted.includes("src/gone.ts"));
  const text = readFileSync(await run(diffFile(r.seal)), "utf-8");
  assert.match(
    text,
    /^--- drop me$/mu,
    "a removed '-- ' line is not rewritten as a header"
  );
  const lines = text.split("\n");

  for (const reg of r.newRegions) {
    assert.match(
      lines[reg.patchStart - 1] ?? "",
      /^@@/u,
      `${reg.id} starts on its hunk header`
    );
  }

  assert.ok(
    fs.existsSync(await run(diffFile(seal))),
    "the previous generation is kept"
  );
  const refreshesResult = await run(loadSeal(seal.id));
  assert.equal(refreshesResult.refreshes, 1);
});

test("range: base moved to head is stale; refresh rebuilds the empty target diff and reopens findings outside it", async () => {
  const dir = repo();
  g(dir, "checkout", "-q", "-b", "feat");
  write(
    dir,
    "src/math.ts",
    "export function div(a: number, b: number) {\n  return Math.floor(a / b)\n}\n"
  );
  g(dir, "commit", "-qam", "floor");

  const seal = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { base: "main", head: "feat", kind: "range" },
    })
  );

  g(dir, "checkout", "-q", "main");
  g(dir, "merge", "-q", "--ff-only", "feat");
  g(dir, "checkout", "-q", "feat");

  const ledger: Ledger = Ledger.make({
    entries: [
      entry("F1", {
        quote: "  return Math.floor(a / b)",
        status: "confirmed",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/math.ts:2"],
            rationale: "",
            verdict: "confirmed",
          }),
        ],
      }),
    ],
    notes: [],
  });

  const s0 = await run(loadSeal(seal.id));

  // finalize renders; the door publishes what it hands back.
  const { md } = await run(
    finalize(s0, ledger, {}).pipe(
      Effect.tap((filed) =>
        ReportPublication.use((reports) =>
          reports.publish(filed.seal, filed.md)
        )
      )
    )
  );

  assert.match(md, /status: \*\*stale\*\*/u);
  const reported = await run(loadSeal(seal.id));
  const directive = present(reported.directive);
  assert.equal(directive.status, "stale");
  assert.ok(
    directive.reasons.some((reason) => reason.includes("code changed"))
  );
  const r = await run(refreshSeal(seal, ledger));
  assert.equal(r.seal.regions.length, 0);
  assert.deepEqual(r.reopened, ["F1"]);
  assert.match(
    present(r.ledger.entries[0]).staleReason ?? "",
    /no longer part of the change/u
  );
  assert.equal(
    present(ledger.entries[0]).status,
    "confirmed",
    "the ledger passed in is unchanged"
  );
});

test("a file renamed from a secret path stays withheld: no diff content, no snapshot", async () => {
  const dir = repo({ ".env": "TOKEN=renamed-secret\n", "src/math.ts": MATH });
  g(dir, "mv", ".env", "config.txt");
  const seal = await local(dir);
  const f = present(seal.files.find((x) => x.path === "config.txt"));
  assert.deepEqual(
    [f.oldPath, f.excluded],
    [".env", "[REDACTED] secret-like path: content withheld"]
  );
  assert.ok(
    !readFileSync(await run(diffFile(seal)), "utf-8").includes("renamed-secret")
  );
  assert.equal(await run(sealedFile(seal, "config.txt")), undefined);
  assert.ok(!fs.existsSync(join(state, seal.id, "snapshot", "config.txt")));
  assert.doesNotMatch(
    await run(grepSealed(seal, "renamed-secret")),
    /config\.txt/u
  );
});

test("a committed rename from a secret path stays withheld from read, grep, ls, and history", async () => {
  const dir = repo({ ".env": "TOKEN=renamed-secret\n", "src/math.ts": MATH });
  g(dir, "mv", ".env", "config.txt");
  g(dir, "commit", "-qm", "rename");

  const c = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  await assert.rejects(run(readable(c, "config.txt")), /withheld/u);
  assert.equal(await run(sealedFile(c, "config.txt")), undefined);
  assert.doesNotMatch(
    await run(grepSealed(c, "renamed-secret")),
    /config\.txt/u
  );
  assert.match(await run(listFiles(c)), /config\.txt {2}\(withheld\)/u);
  await assert.rejects(
    run(history(c, { kind: "blame", path: "config.txt" })),
    /withheld/u
  );
  await assert.rejects(
    run(history(c, { kind: "show", path: "config.txt", rev: "HEAD" })),
    /withheld/u
  );
  const other = await run(readable(c, "src/math.ts"));
  assert.match(other.content, /export/u, "other files stay readable");
});

test("range refresh deltas withhold secrets", async () => {
  const dir = repo();
  g(dir, "checkout", "-q", "-b", "feat");
  write(dir, "src/math.ts", "x\n");
  g(dir, "commit", "-qam", "a");

  const s = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { base: "main", head: "feat", kind: "range" },
    })
  );

  write(dir, ".env", "API_KEY=leakme\n");
  g(dir, "add", "-A");
  g(dir, "commit", "-qm", "b");
  const r = await run(refreshSeal(s, emptyLedger));
  assert.ok(r.files.includes(".env"));
  assert.ok(
    !readFileSync(await run(diffFile(r.seal)), "utf-8").includes("leakme")
  );
});

test("mode-only change after the seal: refresh captures it as a metadata region", async () => {
  const dir = repo({ "run.sh": "echo hi\n" });
  write(dir, "run.sh", "echo hello\n");
  const seal = regions(await local(dir), () => ({ ownerRead: true }));
  makeExecutable(dir, "run.sh");

  const r = await run(refreshSeal(seal, emptyLedger));

  assert.deepEqual(r.files, ["run.sh"]);
  assert.ok(r.newRegions.length >= 1, "the changed region is unread");
  assert.match(
    readFileSync(await run(diffFile(r.seal)), "utf-8"),
    /new mode 100755/u
  );
  const fingerprintResult10 = await run(currentFingerprint(r.seal));
  assert.equal(fingerprintResult10.fingerprint, r.seal.fingerprint);
});

test("typechange refresh: an exec-bit change unreads only the section whose header changed", async () => {
  const dir = repo({ "plain.ts": "p\n" });
  stageLink(dir, "link", "plain.ts");
  g(dir, "commit", "-qm", "link");
  unlinkSync(join(dir, "link"));
  write(dir, "link", "echo hi\n");

  if (windows) {
    g(dir, "rm", "--cached", "--", "link");
    g(dir, "add", "--", "link");
  }

  const seal = regions(await local(dir), () => ({ ownerRead: true }));
  assert.equal(seal.regions.filter((x) => x.file === "link").length, 2);
  makeExecutable(dir, "link");

  const r = await run(refreshSeal(seal, emptyLedger));

  assert.equal(
    r.newRegions.length,
    1,
    "the symlink deletion keeps its receipt"
  );
  const shown = await run(renderRegions(r.seal, r.newRegions, leadOf(r.seal)));
  assert.match(shown.text, /new file mode 100755/u);
  assert.match(shown.text, /\+echo hi/u);
});

test("refresh uses the captured generation to reopen dependent findings", async () => {
  const dir = repo({
    "src/caller.ts": "export const call = () => div(1, 0)\n",
    "src/guard.ts": "export const checked = false\n",
    "src/math.ts": MATH,
  });

  write(dir, "src/math.ts", `${MATH}// first edit\n`);
  const seal = await local(dir);
  write(dir, "src/math.ts", `${MATH}// second edit\n`);

  const ledger = Ledger.make({
    entries: [
      entry("F1", {
        anchor: at("src/caller.ts", 1),
        evidence: ["src/guard.ts:1"],
        quote: "export const call = () => div(1, 0)",
        status: "confirmed",
      }),
    ],
    notes: [],
  });

  let attempt = 0;

  const result = await run(
    refreshSeal(seal, ledger, () =>
      Effect.sync(() => {
        attempt += 1;

        if (attempt === 1) {
          write(dir, "src/guard.ts", "export const checked = true\n");
        }
      })
    )
  );

  assert.equal(attempt, 2);
  assert.deepEqual(result.reopened, ["F1"]);
  assert.match(
    (await run(sealedFile(result.seal, "src/guard.ts"))) ?? "",
    /checked = true/u
  );
});

test("worktree refresh rebuilds the full diff: removed lines anchor on the base; unchanged regions keep receipts", async () => {
  const dir = repo({
    "a.ts": "const one = 1\nconst removed = 2\nconst three = 3\n",
    "b.ts": "bee\n",
  });

  write(
    dir,
    "a.ts",
    "const one = 1\nconst removed = 2\nconst three = 3\nconst four = 4\n"
  );
  write(dir, "b.ts", "bee2\n");
  const seal = regions(await local(dir), () => ({ ownerRead: true }));
  write(dir, "a.ts", "const one = 1\nconst three = 3\nconst four = 4\n");

  const r = await run(refreshSeal(seal, emptyLedger));

  assert.deepEqual(
    r.newRegions.map((x) => x.file),
    ["a.ts"],
    "b.ts kept its read receipt"
  );
  assert.ok(present(r.seal.regions.find((x) => x.file === "b.ts")).ownerRead);
  assert.ok(
    await run(checkQuote(r.seal, at("a.ts", 2, "old"), "const removed = 2")),
    "a line removed after the seal anchors on the base side"
  );
  await assert.rejects(
    run(checkQuote(r.seal, at("a.ts", 2), "const removed = 2")),
    /not found/u
  );
  assert.doesNotMatch(
    readFileSync(await run(diffFile(r.seal)), "utf-8"),
    /# directorate: refresh/u,
    "one coherent base→post-image diff"
  );
});

test("refresh: changing the first hunk keeps receipts for unchanged later hunks in the same file", async () => {
  const base = Array.from(
    { length: 30 },
    (_, i) => `const l${i + 1} = ${i + 1}`
  );

  // Lines 2 and 25 change: two hunks far enough apart not to merge.
  const edited = (early: string) =>
    `${base.with(1, early).with(24, "const late = 25").join("\n")}\n`;

  const dir = repo({ "a.ts": `${base.join("\n")}\n` });

  write(dir, "a.ts", edited("const early = 2"));
  const seal = regions(await local(dir), () => ({ ownerRead: true }));
  assert.equal(seal.regions.length, 2, "two separated hunks");
  write(dir, "a.ts", edited("const earlier = 2"));

  const r = await run(refreshSeal(seal, emptyLedger));

  assert.deepEqual(
    r.newRegions.map((x) => x.newStart),
    [present(seal.regions[0]).newStart],
    "only the changed first hunk is unread"
  );
  assert.ok(
    present(r.seal.regions[1]).ownerRead,
    "the later hunk keeps its receipt"
  );
});

test("interrupting a door command frees the review for the next one", async () => {
  const seal = await local(repo());

  await run(
    withBureau(
      Effect.gen(function* interruptCommand() {
        const started = yield* Deferred.make<boolean>();

        const first = yield* doorWrite(
          seal.id,
          Deferred.succeed(started, true).pipe(Effect.andThen(Effect.never))
        ).pipe(Effect.forkChild);

        yield* Deferred.await(started);
        yield* Fiber.interrupt(first);
        yield* doorWrite(seal.id, Effect.void).pipe(Effect.timeout("1 second"));
      })
    )
  );
});

test("a mutation.lock an older version left in a seal's directory holds up none of its writes, and is left alone", async () => {
  const seal = await local(repo());
  const lock = join(state, seal.id, "mutation.lock");

  // A lock with a live holder record, as a 0.1 server left it: nothing takes it now.
  mkdirSync(lock);
  writeFileSync(
    join(lock, "holder"),
    JSON.stringify({ at: Date.now(), pid: process.pid, token: "x" })
  );

  await run(
    withBureau(doorWrite(seal.id, Effect.void).pipe(Effect.timeout("1 second")))
  );
  assert.equal(fs.existsSync(lock), true);
});

test("cancelling a refresh stops it before its commit: the review stays on its generation, and the next refresh commits", async () => {
  const dir = repo();
  const seal = await local(dir);
  write(dir, "src/math.ts", `${MATH}// moved\n`);

  /** The refresh through the door: its capture's first attempt waits on `hold`. */
  const refresh = (hold: Effect.Effect<void>) =>
    ReviewDoor.use((door) =>
      door.mutate(seal.id, BackgroundWrite.make({}), (review) =>
        Effect.gen(function* refreshing() {
          const r = yield* refreshSeal(
            review.seal,
            yield* review.ledger,
            () => hold
          );

          return { ledger: r.ledger, out: r.seal.gen, seal: r.seal };
        })
      )
    );

  const gens = await run(
    withBureau(
      Effect.gen(function* cancelled() {
        const st = yield* Records;
        const started = yield* Deferred.make<true>();

        const slow = yield* refresh(
          Deferred.succeed(started, true).pipe(Effect.andThen(Effect.never))
        ).pipe(Effect.forkChild);

        yield* Deferred.await(started);
        yield* Fiber.interrupt(slow);
        const kept = (yield* st.load(seal.id)).gen;

        return [kept, yield* refresh(Effect.void)] as const;
      })
    )
  );

  assert.deepEqual(gens, [0, 1]);
});

test("concurrent door commands on one review run one at a time", async () => {
  const seal = await local(repo());

  let active = 0;
  let most = 0;

  const writer = Effect.gen(function* writer() {
    active += 1;
    most = Math.max(most, active);
    yield* Effect.sleep("200 millis");
    active -= 1;
  });

  await run(
    withBureau(
      Effect.forEach(
        Array.from({ length: 4 }),
        () => doorWrite(seal.id, writer),
        { concurrency: "unbounded", discard: true }
      ).pipe(Effect.timeout("10 seconds"))
    )
  );

  assert.equal(most, 1);
});

test("PR freshness with a fake gh: unfetched base move is unverified; unfetched head move is stale", async () => {
  const dir = repo();
  g(dir, "checkout", "-q", "-b", "feat");
  write(dir, "src/math.ts", `${MATH}// pr\n`);
  g(dir, "commit", "-qam", "pr");
  const head = g(dir, "rev-parse", "HEAD").trim();
  const base = g(dir, "rev-parse", "main").trim();
  const json = join(dir, ".git", "pr.json");

  const runPr = withGh(
    `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(json)}));`
  );

  const meta = (h: string, b: string) =>
    writeFileSync(
      json,
      JSON.stringify({
        baseRefName: "main",
        baseRefOid: b,
        headRefName: "feat",
        headRefOid: h,
        number: 7,
        title: "t",
        url: "u",
      })
    );

  writeFileSync(json, "{}");
  await assert.rejects(
    runPr(
      createSeal({
        mode: "default",
        owner: lead,
        repo: dir,
        target: { kind: "pr", pr: "7" },
      })
    ),
    /Invalid GitHub CLI response/u
  );
  meta(head, base);

  const seal = await runPr(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { kind: "pr", pr: "7" },
    })
  );

  const fingerprintResult11 = await runPr(currentFingerprint(seal));
  assert.equal(fingerprintResult11.fingerprint, seal.fingerprint);
  meta(head, "1".repeat(40));
  await assert.rejects(
    runPr(currentFingerprint(seal)),
    /base moved .* not fetched/u
  );
  meta("2".repeat(40), base);
  const cur = await runPr(currentFingerprint(seal));
  assert.match(cur.unfetched ?? "", /PR head moved/u);

  const { md } = await runPr(
    finalize(
      await runPr(loadSeal(seal.id)),
      emptyLedger,
      {},
      Result.succeed(cur)
    )
  );

  assert.match(md, /status: \*\*stale\*\*/u);
});

test("refresh that captures the original fingerprint keeps the same seal and ledger", async () => {
  const dir = repo();
  const sealedText = `${MATH}// original change\n`;

  write(dir, "src/math.ts", sealedText);
  const seal = await local(dir);

  write(dir, "src/math.ts", `${MATH}// movement before refresh\n`);
  let attempts = 0;

  const refreshed = await run(
    refreshSeal(seal, emptyLedger, () =>
      Effect.sync(() => {
        attempts += 1;

        if (attempts === 1) {
          write(dir, "src/math.ts", sealedText);
        }
      })
    )
  );

  assert.equal(attempts, 2, "the first attempt sees drift and retries");
  assert.equal(
    refreshed.seal,
    seal,
    "matching captured bytes are not a new generation"
  );
  assert.equal(refreshed.ledger, emptyLedger);
  assert.deepEqual(
    [refreshed.files, refreshed.newRegions, refreshed.reopened],
    [[], [], []]
  );
});

test("fresh capture reserves the same ID and window across an actual drift retry", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// captured first\n`);
  let attempts = 0;

  const seal = await run(
    Effect.gen(function* captureRetry() {
      yield* TestClock.setTime(DateTime.toEpochMillis(T0));

      return yield* createSeal(
        { mode: "default", owner: lead, repo: dir, target: { kind: "local" } },
        () =>
          Effect.gen(function* driftOnce() {
            attempts += 1;

            if (attempts === 1) {
              write(dir, "src/math.ts", `${MATH}// captured on retry\n`);
              yield* TestClock.adjust("1 minute");
            }
          })
      );
    }).pipe(Effect.provide(TestClock.layer()))
  );

  assert.equal(attempts, 2);
  assert.match(seal.id, /^directorate-20260101000000-[0-9a-f]{6}$/u);
  assert.equal(
    DateTime.toEpochMillis(seal.createdAt),
    DateTime.toEpochMillis(T0),
    "the second attempt uses the reserved start"
  );
  assert.equal(
    DateTime.toEpochMillis(seal.deadline),
    DateTime.toEpochMillis(DateTime.add(T0, { minutes: 20 }))
  );
});
