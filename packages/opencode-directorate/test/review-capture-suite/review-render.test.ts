import { test } from "bun:test";
// Reading and rendering a seal: coverage, regions, quotes, evidence, listings, and history.
import assert from "node:assert/strict";

import { Effect, FileSystem, Path, Schema } from "effect";

import { isSecret } from "../../src/exclusions.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { assess } from "../../src/report/directive.ts";
import {
  checkQuote,
  NotInSeal,
  readable,
  sealedFile,
  Withheld,
} from "../../src/seal/content.ts";
import {
  coverageSummary,
  dispose,
  markShown,
  nextRegions,
  Shown,
} from "../../src/seal/coverage.ts";
import { checkEvidence, depsOf } from "../../src/seal/evidence.ts";
import { InvalidRead } from "../../src/seal/history.ts";
import {
  OUTPUT_MAX_BYTES,
  OUTPUT_MAX_LINES,
} from "../../src/seal/page-budget.ts";
import { AnchorRejected } from "../../src/seal/quote.ts";
import { readerOf } from "../../src/seal/region.ts";
import {
  grepSealed,
  history,
  listFiles,
  readLines,
  renderRegions,
} from "../../src/seal/views.ts";
import { createSeal } from "../capture-fixtures.ts";
import { runScoped, writeText, writeTree } from "../effect-test.ts";
import { emptyLedger } from "../fixtures.ts";
import { harness, sealOf } from "../harness.ts";
import { expectFailure } from "../machine-protocol.ts";
import { add, readSealJson } from "../plugin-support.ts";
import {
  MATH,
  at,
  captureLocal,
  directoryLink,
  entry,
  g,
  lead,
  leadOf,
  local,
  present,
  regions,
  repo,
  run,
  scopedReviewTest,
  scratchRepo,
  write,
} from "../review-support.ts";

const isEvidenceRejected = Schema.is(
  Schema.TaggedStruct("EvidenceRejected", {
    message: Schema.String,
    problems: Schema.Array(Schema.String),
  })
);

// ---------- coverage ----------
test("coverage: size-charged chunks, per-chunk line ranges, owner reads, explicit skips win", async () => {
  const big = `${Array.from(
    { length: 1200 },
    (_, i) => `const v${i} = ${i}`
  ).join("\n")}\n`;

  const dir = repo({ "a.ts": "x\n" });
  write(dir, "big.ts", big);

  const p = await run(
    createSeal({
      mode: "deep-audit",
      owner: lead,
      repo: dir,
      target: { kind: "paths", paths: ["big.ts"] },
    })
  );

  assert.equal(nextRegions(p, leadOf(p), {}).picked.length, 2);

  const ex = nextRegions(p, leadOf(p), {
    ids: p.regions.map((r) => r.id),
  });

  assert.deepEqual(
    [ex.picked.length, ex.omitted],
    [2, ["R3", "R4"]],
    "explicit requests report what they leave out"
  );
  const l = await local(dir);
  assert.deepEqual(
    l.regions.map((r) => [r.newStart, r.newEnd]),
    [
      [1, 399],
      [400, 799],
      [800, 1199],
      [1200, 1200],
    ]
  );
  const R1 = [Shown.make({ complete: true, id: "R1", next: 0 })];

  const scouted = markShown(
    l,
    R1,
    readerOf(SessionIdSchema.make("ses_scout"), l.ownerSession)
  );

  assert.equal(
    coverageSummary(scouted).unread.length,
    4,
    "a scout's read does not cover the lead"
  );
  const read = markShown(scouted, R1, leadOf(scouted));
  assert.equal(coverageSummary(read).read, 1);
  assert.deepEqual(
    read.regions[0]?.readBy,
    ["ses_scout", "owner"],
    "readers are sessions, so two of one role each read everything"
  );
  assert.equal(
    nextRegions(
      read,
      readerOf(SessionIdSchema.make("ses_other"), read.ownerSession),
      {}
    ).picked[0]?.id,
    "R1",
    "another reader of the same role still gets R1"
  );
  assert.equal(l.regions[0]?.readBy.length, 0, "the earlier seal is unchanged");
  const cov = coverageSummary(dispose(read, ["R1"], "skipped", "later").seal);
  assert.deepEqual(
    [cov.read, cov.skipped.length],
    [0, 1],
    "an explicit skip overrides the read receipt"
  );
  assert.deepEqual(
    dispose(l, ["R2"], "reviewed", "fine").coerced,
    ["R2"],
    "reviewed needs a reader"
  );
});

test("blank context lines are numbered even when Git is configured to suppress their prefix", async () => {
  const dir = repo({ "sample.txt": "before\n\nold\nafter\n" });
  g(dir, "config", "diff.suppressBlankEmpty", "true");
  write(dir, "sample.txt", "before\n\nnew\nafter\n");

  const seal = await local(dir);
  const { text } = await run(renderRegions(seal, seal.regions, leadOf(seal)));
  assert.match(text, /^\s+3 \+new$/mu);
  assert.equal(present(seal.regions[0]).newEnd, 4);
});

test("a read segments a giant first line and names the next source line exactly", async () => {
  const dir = repo({ "a.ts": "base\n" });
  const wide = "λ".repeat(1000);
  write(dir, "a.ts", `${wide.repeat(22)}\ntail\n`);
  const seal = await local(dir);

  assert.equal(
    await run(readLines(seal, "a.ts", "new")),
    [
      "a.ts:1-1 of 2 · sealed post-image",
      `    1 ${wide}`,
      ...Array.from({ length: 19 }, () => `    ↪ ${wide}`),
      "[line 1 is 22000 characters; only the first 20120 are shown. Its changed parts are in directorate_diff.]",
      "… 1 more lines (pass start: 2)",
    ].join("\n")
  );
  assert.equal(
    await run(readLines(seal, "a.ts", "new", 2)),
    "a.ts:2-2 of 2 · sealed post-image\n    2 tail"
  );
});

test("renderRegions: old and new line numbers, a byte-bounded page with continuation", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// tail\n`);
  const seal = await local(dir);

  const { text, shown } = await run(
    renderRegions(seal, seal.regions, leadOf(seal))
  );

  assert.deepEqual(shown, [Shown.make({ complete: true, id: "R1", next: 0 })]);
  assert.match(text, /^\s+4 \+\/\/ tail$/mu);
  assert.match(text, /^\s+2\s+2\s+return a \/ b$/mu);

  // Three bytes a character: a character budget would let this page run past OpenCode's 50 KiB cut.
  const wide = `${Array.from(
    { length: 300 },
    (_, i) => `const v${i} = "${"€".repeat(900)}"`
  ).join("\n")}\n`;

  const dir2 = repo({ "a.ts": "x\n" });
  write(dir2, "w.ts", wide);

  const p = await run(
    createSeal({
      mode: "deep-audit",
      owner: lead,
      repo: dir2,
      target: { kind: "paths", paths: ["w.ts"] },
    })
  );

  const first = await run(renderRegions(p, p.regions, leadOf(p)));
  assert.ok(
    Buffer.byteLength(first.text) <= OUTPUT_MAX_BYTES + 500,
    `${Buffer.byteLength(first.text)}`
  );
  const [firstRegion] = first.shown;
  assert.equal(firstRegion?.complete, false);

  const p2 = regions(p, (_, i) =>
    i ? {} : { offsets: { owner: firstRegion.next } }
  );

  const second = await run(renderRegions(p2, p2.regions, leadOf(p2)));
  assert.match(second.text, /continued from body line/u);
  const one = "y".repeat(150_000);
  const dir3 = repo({ "a.ts": "x\n" });
  write(dir3, "one.json", `${one}\n`);

  const p3 = await run(
    createSeal({
      mode: "deep-audit",
      owner: lead,
      repo: dir3,
      target: { kind: "paths", paths: ["one.json"] },
    })
  );

  const r3 = await run(renderRegions(p3, p3.regions, leadOf(p3)));
  assert.ok(
    Buffer.byteLength(r3.text) <= OUTPUT_MAX_BYTES + 500,
    "a long line is paged, not dumped"
  );
  assert.match(r3.text, /↪ y{100}/u, "continuation segments");
  assert.equal(
    r3.shown[0]?.complete,
    false,
    "a region is complete only when every segment was shown"
  );

  const pages = await run(
    Effect.gen(function* countPages() {
      let paged = markShown(p3, r3.shown, leadOf(p3));
      let pageCount = 1;

      for (let done = false; !done && pageCount < 10; pageCount += 1) {
        const r = yield* renderRegions(paged, paged.regions, leadOf(paged));
        const [receipt] = r.shown;
        assert.ok(receipt);
        done = receipt.complete;
        paged = markShown(paged, r.shown, leadOf(paged));
      }

      return pageCount;
    })
  );

  assert.ok(pages >= 3 && pages < 10, `paged in ${pages} calls`);
  const rl = await run(readLines(p3, "one.json", "new"));
  assert.match(rl, /only the first \d+ are shown/u);
  assert.ok(
    Buffer.byteLength(await run(readLines(p, "w.ts", "new"))) <=
      OUTPUT_MAX_BYTES + 500,
    "directorate_read pages by bytes too"
  );
  const short = `${Array.from({ length: 3000 }, () => "x").join("\n")}\n`;
  write(dir3, "short.ts", short);

  const p4 = await run(
    createSeal({
      mode: "deep-audit",
      owner: lead,
      repo: dir3,
      target: { kind: "paths", paths: ["short.ts"] },
    })
  );

  const many = await run(renderRegions(p4, p4.regions, leadOf(p4)));
  assert.ok(
    many.text.split("\n").length <= OUTPUT_MAX_LINES + 20,
    "and by lines"
  );
});

// ---------- quotes and evidence ----------
test("quotes: exact lines pass and snap to the real line; fragments and hallucinations fail", async () => {
  const dir = repo();
  write(
    dir,
    "src/math.ts",
    `${MATH}\n\n\n\n\n\nexport const z = div(1, 0)\n}\n`
  );
  const seal = await local(dir);
  assert.deepEqual(
    await run(
      checkQuote(seal, at("src/math.ts", 10), "export const z = div(1, 0)")
    ),
    at("src/math.ts", 10)
  );

  const lineResult = await run(
    checkQuote(seal, at("src/math.ts", 8), "export const z = div(1, 0)")
  );

  assert.equal(lineResult.line, 10, "snapped");

  const quoteRejection = async (line: number, text: string) => {
    const rejected = expectFailure(
      await run(Effect.exit(checkQuote(seal, at("src/math.ts", line), text))),
      Schema.is(AnchorRejected)
    );

    return rejected.message;
  };

  assert.match(
    await quoteRejection(11, "}"),
    /too short/u,
    "a lone brace identifies nothing"
  );
  assert.match(await quoteRejection(10, "div(1, 0)"), /fragment/u);
  assert.match(
    await quoteRejection(1, "b: number) {\nreturn a /"),
    /fragment/u
  );
  assert.match(await quoteRejection(10, "return a % b"), /does not appear/u);
  assert.match(
    await quoteRejection(1, "export const z = div(1, 0)"),
    /appears at line 10/u
  );

  const multi = await run(
    checkQuote(
      seal,
      at("src/math.ts", 1),
      "export function div(a: number, b: number) {\n  return a / b"
    )
  );

  assert.deepEqual([multi.line, multi.endLine], [1, 2]);
});

test("evidence reports the sealed side's line count when neither side fits", async () => {
  const dir = repo({ "src/a.ts": "first\nsecond\n" });
  write(dir, "src/a.ts", "replacement\n");
  const seal = await local(dir);

  const rejected = expectFailure(
    await run(Effect.exit(checkEvidence(seal, ["src/a.ts:3"]))),
    isEvidenceRejected
  );

  assert.equal(
    rejected.message,
    "Rejected evidence: src/a.ts:3: line outside file (1 lines)"
  );
});

test("evidence: sealed files, ignored dependencies, URLs; paths normalized; bad refs rejected", async () => {
  const dir = repo({ ".gitignore": "node_modules/\n", "src/math.ts": MATH });
  write(dir, "src/math.ts", "export const z = 1\n");
  write(dir, "node_modules/lib/index.js", "module.exports = 1\n");
  const seal = await local(dir);

  const ok = await run(
    checkEvidence(seal, [
      "./src/math.ts:1",
      "node_modules/lib/index.js:1",
      "https://example.com/doc",
    ])
  );

  assert.deepEqual(ok, [
    "src/math.ts:1",
    "node_modules/lib/index.js:1",
    "https://example.com/doc",
  ]);

  const bad = [
    "src/math.ts:99",
    "nope.ts:1",
    "garbage",
    "../x:1",
    "src/math.ts:2-1",
  ];

  const rejected = expectFailure(
    await run(Effect.exit(checkEvidence(seal, bad))),
    isEvidenceRejected
  );

  assert.ok(bad.every((ref) => rejected.message.includes(`${ref}:`)));
  assert.match(rejected.message, /line outside file/u);
  assert.match(rejected.message, /invalid line range/u);

  // Agents add side markers and notes; the rejection says what to drop.
  const sideMarker = expectFailure(
    await run(Effect.exit(checkEvidence(seal, ["src/math.ts:1 (old)"]))),
    isEvidenceRejected
  );

  assert.match(
    sideMarker.message,
    /no side marker such as \(old\).*notes such as "none: searched …" go in trigger, brief, or rationale/u
  );
  // math.ts shrank to one line; its removed lines are still evidence on the base side.
  assert.deepEqual(await run(checkEvidence(seal, ["src/math.ts:3"])), [
    "src/math.ts:3",
  ]);
  assert.deepEqual(
    [...depsOf(entry("F1", { evidence: ["./src/a.ts:5"] }))].toSorted(),
    ["src/a.ts", "src/math.ts"]
  );
});

test(
  "listings: worktree seals list what was sealed; dependency directories list one level from disk with link targets",
  scopedReviewTest(function* sealedAndLiveListings() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const dir = yield* scratchRepo({
      ".gitignore": "node_modules/\n",
      "old.ts": "x\n",
      "src/math.ts": MATH,
    });

    yield* writeText(path.join(dir, "src/new.ts"), "export const n = 1\n");
    yield* fs.remove(path.join(dir, "old.ts"));
    const seal = yield* captureLocal(dir);
    // Edits after sealing are not what directorate_read reads, so they are not listed either.
    yield* writeText(path.join(dir, "src/later.ts"), "later\n");
    yield* fs.remove(path.join(dir, "src/new.ts"));
    assert.match(
      yield* listFiles(seal),
      /^3 files at the seal\n\.gitignore\nsrc\/math\.ts\nsrc\/new\.ts$/u
    );
    assert.match(
      yield* listFiles(seal, "src"),
      /^2 files under src at the seal\nsrc\/math\.ts\nsrc\/new\.ts$/u
    );

    // Bun and pnpm link packages into a store whose names cannot be guessed; a listing shows where each link goes.
    yield* writeTree(dir, {
      "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg/index.js":
        "module.exports = 1\n",
      "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg/.env": "KEY=1\n",
    });
    yield* fs.makeDirectory(path.join(dir, "app/node_modules"), {
      recursive: true,
    });
    directoryLink(
      path.join(dir, "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg"),
      path.join(dir, "app/node_modules/pkg")
    );
    const links = yield* listFiles(seal, "app/node_modules");
    assert.match(
      links,
      /^1 entries in app\/node_modules · installed dependency directory on disk, not part of the sealed change; one level\n/u
    );
    assert.match(
      links,
      /^pkg\/ -> node_modules\/\.bun\/pkg@1\.0\.0\+abc123\/node_modules\/pkg$/mu
    );
    const pkg = yield* listFiles(seal, "app/node_modules/pkg");
    assert.match(
      pkg,
      /^2 entries in app\/node_modules\/pkg \(resolves to node_modules\/\.bun\/pkg@1\.0\.0\+abc123\/node_modules\/pkg\)/u
    );
    assert.match(pkg, /^\.env {2}\(withheld\)$/mu);
    assert.match(pkg, /^index\.js$/mu);
    directoryLink(path.join(dir, ".."), path.join(dir, "node_modules/up"));
    assert.match(
      yield* listFiles(seal, "node_modules"),
      /^up\/ -> \(outside the repository\)$/mu,
      "a link to the repository's parent is outside it"
    );

    const liveResult2 = yield* readable(seal, "app/node_modules/pkg/index.js");

    assert.equal(liveResult2.live, true);

    const missingDir = expectFailure(
      yield* Effect.exit(listFiles(seal, "node_modules/missing")),
      Schema.is(NotInSeal)
    );

    assert.match(
      missingDir.message,
      /not found \(installed dependencies: directorate_ls lists a dependency directory\)/u
    );

    const missingFile = expectFailure(
      yield* Effect.exit(readable(seal, "app/node_modules/pkg/nope.js")),
      Schema.is(NotInSeal)
    );

    assert.match(
      missingFile.message,
      /directorate_ls lists a dependency directory/u
    );
  })
);

// ---------- ledger rules ----------
// ---------- sealed search and history ----------
test("grepSealed: sealed head for commit targets, hides secrets, translates \\|", async () => {
  const dir = repo({
    ".env": "needle=secret\n",
    "src/a.ts": "const needle = 1\nconst pin = 2\n",
  });

  write(dir, "src/a.ts", "const other = 1\n");

  const seal = await run(
    createSeal({
      mode: "standard",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  const out = await run(grepSealed(seal, "needle\\|pin"));
  assert.match(out, /src\/a.ts:1:const needle = 1/u);
  assert.match(out, /src\/a.ts:2:const pin = 2/u);
  assert.match(out, /translated/u);
  assert.ok(!out.includes("secret"));
});

test("history: log, blame, show with fixed arguments; secrets and option injection refused", async () => {
  const dir = repo({ "config/master.key": "k\n", "src/a.ts": "a\n" });
  write(dir, "src/a.ts", "b\n");
  g(dir, "commit", "-qam", "second commit");

  const seal = await run(
    createSeal({
      mode: "standard",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  assert.match(
    await run(history(seal, { kind: "log", path: "src/a.ts" })),
    /second commit/u
  );
  assert.match(
    await run(history(seal, { kind: "blame", path: "src/a.ts" })),
    /\) b$/mu
  );
  assert.match(
    await run(history(seal, { kind: "show", rev: "HEAD" })),
    /second commit/u
  );

  const withheld = expectFailure(
    await run(
      Effect.exit(
        history(seal, { kind: "show", path: "config/master.key", rev: "HEAD" })
      )
    ),
    Schema.is(Withheld)
  );

  assert.match(withheld.message, /withheld/u);

  const invalid = expectFailure(
    await run(
      Effect.exit(history(seal, { kind: "show", rev: "--output=/tmp/x" }))
    ),
    Schema.is(InvalidRead)
  );

  assert.match(invalid.message, /Invalid revision/u);
});

// ---------- round 3 regressions ----------
test("paths mode: unchanged committed files render, read, and anchor; '.' and no paths mean the whole repo", async () => {
  const dir = repo({
    "lib/b.ts": "export const b = 1\n",
    "src/keep.ts": "export const keep = 1\nexport const two = 2\n",
  });

  write(dir, "lib/b.ts", "export const b = 2\n");

  const checkPaths = async (paths?: string[]) => {
    const s = await run(
      createSeal({
        mode: "deep-audit",
        owner: lead,
        repo: dir,
        target: { kind: "paths", paths },
      })
    );

    const keep = present(s.regions.find((r) => r.file === "src/keep.ts"));
    const { text, shown } = await run(renderRegions(s, [keep], leadOf(s)));
    assert.match(
      text,
      /1 export const keep = 1\n\s+2 export const two = 2/u,
      `rendered for paths=${JSON.stringify(paths)}`
    );
    assert.equal(shown[0]?.complete, true);
    assert.equal(
      present(s.files.find((f) => f.path === "src/keep.ts")).status,
      "unchanged"
    );
    assert.match(
      await run(readLines(s, "src/keep.ts", "new")),
      /export const two = 2/u
    );
    assert.notEqual(
      await run(checkQuote(s, at("src/keep.ts", 2), "export const two = 2")),
      undefined
    );
    assert.match(
      (await run(sealedFile(s, "lib/b.ts"))) ?? "",
      /b = 2/u,
      "changed files come from the snapshot"
    );
  };

  await checkPaths();
  await checkPaths(["."]);
  await checkPaths(["src", "lib"]);
});

test("secret filter: data files withheld, source files reviewed; a changed secret file makes the review partial", async () => {
  for (const p of [
    "config/secrets.yaml",
    "secrets.json",
    ".envrc",
    "prod.tfvars",
    "terraform.tfstate",
    "credentials.json",
    "config/master.key",
    "app/.env.local",
  ]) {
    assert.ok(isSecret(p), p);
  }

  for (const p of [
    "src/secrets.ts",
    "app/models/secret.rb",
    "lib/client_secret.go",
    "src/auth/credentials.ts",
    "tests/secret.spec.ts",
    ".env.example",
  ]) {
    assert.ok(!isSecret(p), p);
  }

  const dir = repo({
    "config/secrets.yaml": "a: 1\n",
    "src/secrets.ts": "export const x = 1\n",
  });

  write(dir, "src/secrets.ts", 'export const x = "hard-coded"\n');
  write(dir, "config/secrets.yaml", "a: 2\n");
  const seal = regions(await local(dir), () => ({ ownerRead: true }));
  assert.ok(
    seal.regions.some((r) => r.file === "src/secrets.ts"),
    "source named 'secrets' is reviewed"
  );
  const a = assess(seal, emptyLedger, {}, "normal");
  assert.equal(a.status, "partial");
  assert.match(a.reasons.join(","), /secret-like file was withheld/u);
  // Withheld under the lockfile reason, yet its old name is a secret: counted by path, not by the reason's wording.
  const moved = repo({ "config/secrets.yaml": "token: abc123\n" });
  g(moved, "mv", "config/secrets.yaml", "yarn.lock");
  const m = await local(moved);
  assert.deepEqual(
    m.files.map((f) => [f.path, f.oldPath, f.excluded]),
    [
      [
        "yarn.lock",
        "config/secrets.yaml",
        "lockfile: review the manifest change instead",
      ],
    ]
  );
  assert.match(
    assess(m, emptyLedger, {}, "normal").reasons.join(","),
    /1 changed secret-like file was withheld/u
  );
});

test("history: directory paths and pathspec magic cannot reach withheld files", async () => {
  const dir = repo({
    "config/app.ts": "x\n",
    "config/secrets.yaml": "token: abc123\n",
  });

  write(dir, "config/secrets.yaml", "token: zzz999\n");
  write(dir, "config/app.ts", "y\n");
  g(dir, "commit", "-qam", "rotate");

  const seal = await run(
    createSeal({
      mode: "standard",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  const rejectsPath = async (path: string) => {
    const invalid = expectFailure(
      await run(
        Effect.exit(history(seal, { kind: "show", path, rev: "HEAD" }))
      ),
      Schema.is(InvalidRead)
    );

    assert.match(invalid.message, /not a file/u);
  };

  await rejectsPath("config");
  await rejectsPath("config/*");
  const stat = await run(history(seal, { kind: "show", rev: "HEAD" }));
  assert.ok(!stat.includes("zzz999") && !stat.includes("abc123"));
  assert.ok(
    !/secrets\.yaml/u.test(stat),
    "withheld names are dropped from the file list"
  );
  assert.match(
    await run(
      history(seal, { kind: "show", path: "config/app.ts", rev: "HEAD" })
    ),
    /\+y/u
  );
});

test("[case:withheld-rename-views] registered review tools withhold content renamed from a secret-like path", async () => {
  const oldPath = "src/.env";
  const newPath = "src/settings.txt";
  const safePath = "src/neighbor.ts";
  const hiddenBefore = "rename_witness_hidden_before_71fb";
  const hiddenAfter = "rename_witness_hidden_after_84ca";
  const safeBefore = "rename_witness_safe_before_12db";
  const safeAfter = "rename_witness_safe_after_93ce";
  const protectedText = /rename_witness_hidden_/u;

  const context =
    "stable line keeps similarity high across the rename\n".repeat(12);

  const dir = repo({
    [oldPath]: `${hiddenBefore}\n${context}`,
    [safePath]: `export const value = "${safeBefore}"\n`,
  });

  g(dir, "mv", oldPath, newPath);
  write(dir, newPath, `${hiddenAfter}\n${context}`);
  const safeQuote = `export const value = "${safeAfter}"`;
  write(dir, safePath, `${safeQuote}\n`);
  g(dir, "commit", "-qam", "Move settings and update the neighbor");
  assert.match(
    g(dir, "diff-tree", "-r", "--no-commit-id", "--name-status", "-M", "HEAD"),
    /^R\d+\tsrc\/\.env\tsrc\/settings\.txt$/mu,
    "Git must classify the protected change as a rename"
  );

  const { call } = await harness(dir);

  const opened = await call("directorate_seal", {
    mode: "standard",
    target: { commit: "HEAD", kind: "commit" },
  });

  const seal = sealOf(opened.content);
  const stored = await runScoped(readSealJson(seal));
  const captured = present(stored.files.find((file) => file.path === newPath));

  assert.deepEqual([captured.status, captured.oldPath], ["renamed", oldPath]);

  const response = async (
    name: string,
    input: Parameters<typeof call>[1] = {}
  ) => {
    const result = await call(name, { ...input, seal });

    return result.content;
  };

  const withheld = async (
    name: string,
    input: Parameters<typeof call>[1],
    assertion: string
  ) => {
    let result;

    try {
      result = { content: await response(name, input), rejected: false };
    } catch (error) {
      result = { content: String(error), rejected: true };
    }

    assert.ok(
      result.rejected &&
        /withheld/u.test(result.content) &&
        !protectedText.test(result.content),
      `${assertion}: ${result.content}`
    );
  };

  const newRead = await response("directorate_read", { path: safePath });

  const oldRead = await response("directorate_read", {
    path: safePath,
    side: "old",
  });

  assert.ok(newRead.includes(safeAfter));
  assert.ok(oldRead.includes(safeBefore));
  await withheld(
    "directorate_read",
    { path: newPath, side: "new" },
    "[assert:rename-read-withheld] the destination read withholds the protected post-image"
  );
  await withheld(
    "directorate_read",
    { path: oldPath, side: "old" },
    "the source read withholds the protected base image"
  );

  const listed = await response("directorate_ls", { dir: "src" });
  assert.match(listed, /^src\/neighbor\.ts$/mu);
  assert.doesNotMatch(listed, protectedText);
  assert.match(
    listed,
    /^src\/settings\.txt {2}\(withheld\)$/mu,
    "[assert:rename-list-withheld] the destination is listed as withheld"
  );

  const diff = await response("directorate_diff");
  assert.ok(diff.includes(safeBefore) && diff.includes(safeAfter));
  assert.doesNotMatch(
    diff,
    protectedText,
    "[assert:rename-diff-withheld] the diff omits both protected images"
  );
  assert.doesNotMatch(
    await response("directorate_diff", { file: newPath }),
    protectedText
  );

  const grep = await response("directorate_grep", {
    pattern: "rename_witness_",
    fixed: true,
  });

  assert.ok(grep.includes(`${safePath}:1:${safeQuote}`));
  assert.doesNotMatch(
    grep,
    protectedText,
    "[assert:rename-grep-withheld] search omits the matching protected line"
  );

  const rev = "HEAD";

  const log = await response("directorate_history", {
    kind: "log",
    path: newPath,
    rev,
  });

  assert.match(log, /Move settings and update the neighbor/u);
  assert.doesNotMatch(log, protectedText);

  const summary = await response("directorate_history", { kind: "show", rev });

  assert.ok(summary.includes(safePath));
  assert.doesNotMatch(summary, protectedText);

  const blame = await response("directorate_history", {
    kind: "blame",
    path: safePath,
    rev,
  });

  assert.ok(blame.includes(safeAfter));
  await withheld(
    "directorate_history",
    { kind: "blame", path: newPath, rev },
    "[assert:rename-blame-withheld] blame withholds the protected destination line"
  );

  const show = await response("directorate_history", {
    kind: "show",
    path: safePath,
    rev,
  });

  assert.ok(show.includes(safeBefore) && show.includes(safeAfter));
  await withheld(
    "directorate_history",
    { kind: "show", path: newPath, rev },
    "[assert:rename-show-withheld] show withholds the protected destination patch"
  );

  const finding = add(seal, { line: 1, path: safePath, quote: safeQuote });

  await withheld(
    "directorate_ledger_add",
    { ...finding, evidence: [`${newPath}:1`] },
    "[assert:rename-evidence-withheld] protected destination lines cannot be accepted as evidence"
  );
  await withheld(
    "directorate_ledger_add",
    { ...finding, evidence: [`${oldPath}:1`] },
    "protected source lines cannot be accepted as evidence"
  );

  const receipt = await response("directorate_ledger_add", {
    ...finding,
    evidence: [`${safePath}:1`],
  });

  assert.match(receipt, /Recorded F1 \(open\)/u);

  const dossier = await response("directorate_ledger_list", { ids: ["F1"] });

  assert.ok(dossier.includes(`evidence: ${safePath}:1`));
  assert.doesNotMatch(dossier, protectedText);

  const verdict = async (path: string) =>
    await call(
      "directorate_ledger_verdict",
      {
        evidence: [`${path}:1`],
        id: "F1",
        rationale: "Checked the safe neighbor.",
        seal,
        verdict: "confirmed",
      },
      "directorate_compliance",
      "ref"
    );

  await assert.rejects(verdict(newPath), {
    message:
      /^(?![\s\S]*rename_witness_hidden_)Rejected evidence: src\/settings\.txt:1: .*withheld/u,
  });

  const decided = await verdict(safePath);

  assert.match(decided.content, /F1 → confirmed/u);
  assert.doesNotMatch(decided.content, protectedText);
});

test("quote snapping prefers the nearest match, not the first one above", async () => {
  const dir = repo();
  write(dir, "y.ts", "  return cached\nconst a = 1\n  return cached\n");
  const s2 = await local(dir);

  const lineResult2 = await run(
    checkQuote(s2, at("y.ts", 3), "  return cached")
  );

  assert.equal(lineResult2.line, 3);

  const lineResult3 = await run(
    checkQuote(s2, at("y.ts", 2), "  return cached")
  );

  assert.equal(
    lineResult3.line,
    3,
    "ties go to the line below (distance order 0, +1, -1)"
  );
});
