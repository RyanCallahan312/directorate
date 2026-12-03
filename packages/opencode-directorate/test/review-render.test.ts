// Reading and rendering a seal: coverage, regions, quotes, evidence, listings, history, verdict rules, the Directive.
import assert from "node:assert/strict";
import nodePath from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { isSecret } from "../src/exclusions.ts";
import { Actor } from "../src/feature/agents/agent.ts";
import { Dispatch } from "../src/feature/dispatch/lifecycle.ts";
import {
  currentSeverity,
  decide,
  reopen,
  unresolved,
  verdictError,
} from "../src/feature/ledger/decide.ts";
import {
  Entry,
  EntryIdSchema,
  Ledger,
  Note,
  Verdict,
} from "../src/feature/ledger/entry.ts";
import { assess } from "../src/feature/report/directive.ts";
import { renderReport } from "../src/feature/report/render.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { checkQuote, readable, sealedFile } from "../src/seal/content.ts";
import {
  coverageSummary,
  dispose,
  markShown,
  Shown,
  nextRegions,
} from "../src/seal/coverage.ts";
import { checkEvidence, depsOf } from "../src/seal/evidence.ts";
import { OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES } from "../src/seal/page-budget.ts";
import { Seal } from "../src/seal/record.ts";
import { pageRegions } from "../src/seal/region-page.ts";
import { readerOf, Region } from "../src/seal/region.ts";
import {
  grepSealed,
  history,
  listFiles,
  readLines,
  renderRegions,
} from "../src/seal/views.ts";
import { bareSeal, createSeal, emptyLedger } from "./fixtures.ts";
import {
  MATH,
  T0,
  at,
  confirmedBy,
  directoryLink,
  duplicateOf,
  entry,
  g,
  join,
  lead,
  leadOf,
  local,
  mkdirSync,
  present,
  refuter,
  regions,
  repo,
  rmSync,
  run,
  scout,
  write,
} from "./review-support.ts";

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
      mode: "full",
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

const wholeFileRegion = (id: string, file: string, lines: number) =>
  Region.make({
    file,
    id,
    newEnd: lines,
    newStart: 1,
    patchEnd: 0,
    patchStart: 0,
    readBy: [],
  });

test("region IDs outrank file selection and the first region can exceed 600 lines", () => {
  const one = wholeFileRegion("R1", "a.ts", 601);
  const two = wholeFileRegion("R2", "b.ts", 1);
  const three = wholeFileRegion("R3", "a.ts", 1);
  const seal = bareSeal({ regions: [one, two, three] });

  assert.deepEqual(
    nextRegions(seal, leadOf(seal), { file: "b.ts", ids: ["R3", "R1"] }),
    {
      omitted: ["R3"],
      picked: [one],
    }
  );
  assert.deepEqual(nextRegions(seal, leadOf(seal), {}), {
    omitted: [],
    picked: [one],
  });
});

test("a page gives no receipt for missing, partial, or undisplayed regions", () => {
  const items = ["R1", "R2", "R3", "R4"].map((id) =>
    Region.make({
      file: "a.ts",
      id,
      newEnd: 1,
      newStart: 1,
      patchEnd: 1,
      patchStart: 1,
      readBy: [],
    })
  );

  const seal = bareSeal({ regions: items });
  const reader = leadOf(seal);

  const page = pageRegions(
    [
      { body: ["complete"], id: "R1", offset: 0, title: "### R1" },
      { body: [], id: "R2", missing: true, offset: 0, title: "### R2" },
      {
        body: ["partial", "λ".repeat(30_000)],
        id: "R3",
        offset: 0,
        title: "### R3",
      },
      { body: ["not shown"], id: "R4", offset: 0, title: "### R4" },
    ],
    undefined,
    false
  );

  const updated = markShown(seal, page.shown, reader);

  assert.deepEqual(
    page.shown.map((s) => s.id),
    ["R1", "R2", "R3"]
  );
  assert.deepEqual(
    updated.regions.map((r) => [r.offsets?.owner, r.readBy]),
    [
      [0, ["owner"]],
      [undefined, []],
      [1, []],
      [undefined, []],
    ]
  );

  assert.equal(updated.regions[1], seal.regions[1]);
  assert.equal(updated.regions[3], seal.regions[3]);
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
      mode: "full",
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
      mode: "full",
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
      mode: "full",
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
  await assert.rejects(
    run(checkQuote(seal, at("src/math.ts", 11), "}")),
    /too short/u,
    "a lone brace identifies nothing"
  );
  await assert.rejects(
    run(checkQuote(seal, at("src/math.ts", 10), "div(1, 0)")),
    /fragment/u
  );
  await assert.rejects(
    run(checkQuote(seal, at("src/math.ts", 1), "b: number) {\nreturn a /")),
    /fragment/u
  );
  await assert.rejects(
    run(checkQuote(seal, at("src/math.ts", 10), "return a % b")),
    /does not appear/u
  );
  await assert.rejects(
    run(checkQuote(seal, at("src/math.ts", 1), "export const z = div(1, 0)")),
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

  await assert.rejects(run(checkEvidence(seal, ["src/a.ts:3"])), {
    message: "Rejected evidence: src/a.ts:3: line outside file (1 lines)",
  });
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

  await assert.rejects(
    run(checkEvidence(seal, bad)),
    (e: Error) =>
      bad.every((ref) => e.message.includes(`${ref}:`)) &&
      /line outside file/u.test(e.message) &&
      /invalid line range/u.test(e.message)
  );
  // Agents add side markers and notes; the rejection says what to drop.
  await assert.rejects(
    run(checkEvidence(seal, ["src/math.ts:1 (old)"])),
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

test("depsOf: the anchor and every path:line ref in the entry's and its verdicts' evidence, each path once; URLs and notes are not files", () => {
  const cited = entry("F1", {
    anchor: at("src/a.ts", 1),
    evidence: [
      "./src/b.ts:5",
      "src/a.ts:2",
      "https://example.com/c.ts:3",
      "none: searched",
    ],
    verdicts: [confirmedBy(refuter, ["lib/d.ts:1-2", "./src/b.ts:7"])],
  });

  assert.deepEqual([...depsOf(cited)].toSorted(), [
    "lib/d.ts",
    "src/a.ts",
    "src/b.ts",
  ]);
});

test("listings: worktree seals list what was sealed; dependency directories list one level from disk with link targets", async () => {
  const dir = repo({
    ".gitignore": "node_modules/\n",
    "old.ts": "x\n",
    "src/math.ts": MATH,
  });

  write(dir, "src/new.ts", "export const n = 1\n");
  rmSync(join(dir, "old.ts"));
  const seal = await local(dir);
  // Edits after sealing are not what directorate_read reads, so they are not listed either.
  write(dir, "src/later.ts", "later\n");
  rmSync(join(dir, "src/new.ts"));
  assert.match(
    await run(listFiles(seal)),
    /^3 files at the seal\n\.gitignore\nsrc\/math\.ts\nsrc\/new\.ts$/u
  );
  assert.match(
    await run(listFiles(seal, "src")),
    /^2 files under src at the seal\nsrc\/math\.ts\nsrc\/new\.ts$/u
  );

  // Bun and pnpm link packages into a store whose names cannot be guessed; a listing shows where each link goes.
  write(
    dir,
    "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg/index.js",
    "module.exports = 1\n"
  );
  write(
    dir,
    "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg/.env",
    "KEY=1\n"
  );
  mkdirSync(join(dir, "app/node_modules"), { recursive: true });
  directoryLink(
    join(dir, "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg"),
    join(dir, "app/node_modules/pkg")
  );
  const links = await run(listFiles(seal, "app/node_modules"));
  assert.match(
    links,
    /^1 entries in app\/node_modules · installed dependency directory on disk, not part of the sealed change; one level\n/u
  );
  assert.match(
    links,
    /^pkg\/ -> node_modules\/\.bun\/pkg@1\.0\.0\+abc123\/node_modules\/pkg$/mu
  );
  const pkg = await run(listFiles(seal, "app/node_modules/pkg"));
  assert.match(
    pkg,
    /^2 entries in app\/node_modules\/pkg \(resolves to node_modules\/\.bun\/pkg@1\.0\.0\+abc123\/node_modules\/pkg\)/u
  );
  assert.match(pkg, /^\.env {2}\(withheld\)$/mu);
  assert.match(pkg, /^index\.js$/mu);
  directoryLink(nodePath.dirname(dir), join(dir, "node_modules/up"));
  assert.match(
    await run(listFiles(seal, "node_modules")),
    /^up\/ -> \(outside the repository\)$/mu,
    "a link to the repository's parent is outside it"
  );

  const liveResult2 = await run(
    readable(seal, "app/node_modules/pkg/index.js")
  );

  assert.equal(liveResult2.live, true);
  await assert.rejects(
    run(listFiles(seal, "node_modules/missing")),
    /not found \(installed dependencies: directorate_ls lists a dependency directory\)/u
  );
  await assert.rejects(
    run(readable(seal, "app/node_modules/pkg/nope.js")),
    /directorate_ls lists a dependency directory/u
  );
});

// ---------- ledger rules ----------
test("verdict rules: lead decides only minor entries by others; refuter decides the rest; authors may withdraw", () => {
  const F1 = entry("F1");
  const F2 = entry("F2", { severity: "important" });
  const F3 = entry("F3", { raisedBy: lead });
  const F4 = entry("F4", { status: "refuted" });
  const ledger: Ledger = Ledger.make({ entries: [F1, F2, F3, F4], notes: [] });

  const v = (
    e: Entry,
    by: Actor,
    verdict: Verdict["verdict"],
    extra: Partial<Verdict> = {}
  ) => verdictError(e, by, { evidence: ["a:1"], verdict, ...extra }, ledger);

  const lead2 = Actor.make({
    agent: "directorate_liaison",
    session: SessionIdSchema.make("ses_other"),
  });

  assert.equal(v(F1, lead, "confirmed"), undefined);
  assert.match(
    v(F1, lead, "confirmed", { severity: "important" }) ?? "",
    /only as minor/u
  );
  assert.match(v(F2, lead, "confirmed") ?? "", /needs directorate_compliance/u);
  assert.match(
    v(F2, lead, "refuted") ?? "",
    /needs directorate_compliance/u,
    "lead cannot bury an important entry"
  );
  assert.match(
    v(F2, lead, "duplicate", { of: EntryIdSchema.make("F1") }) ?? "",
    /needs directorate_compliance/u
  );
  assert.equal(v(F2, refuter, "confirmed"), undefined);
  assert.match(
    v(F1, scout, "refuted") ?? "",
    /Only directorate_liaison or directorate_compliance/u
  );
  assert.match(v(F3, lead2, "confirmed") ?? "", /only directorate_compliance/u);
  assert.match(v(F3, lead, "confirmed") ?? "", /raised in this session/u);
  assert.equal(
    v(F3, lead, "refuted"),
    undefined,
    "authors may withdraw their own open entries"
  );
  assert.match(
    v(F4, lead, "confirmed") ?? "",
    /Only directorate_compliance may re-decide/u
  );
  assert.equal(v(F4, refuter, "confirmed"), undefined);
  assert.match(
    v(F1, lead, "duplicate", { of: EntryIdSchema.make("F4") }) ?? "",
    /only of open or confirmed/u
  );
  assert.match(
    verdictError(F1, lead, { evidence: [], verdict: "refuted" }, ledger) ?? "",
    /counterevidence/u
  );
});

test("severity follows the current generation: a reopened upgraded entry still needs the refuter", () => {
  const F1 = entry("F1", {
    status: "confirmed",
    verdicts: [
      Verdict.make({
        at: T0,
        by: refuter,
        evidence: ["a:1"],
        rationale: "",
        severity: "blocking",
        verdict: "confirmed",
      }),
    ],
  });

  assert.equal(currentSeverity(F1), "blocking");
  const R1 = reopen(F1, "code changed");
  assert.deepEqual(
    [R1.status, R1.severity, R1.verdicts.length, present(R1.history).length],
    ["open", "blocking", 0, 1]
  );
  assert.equal(F1.status, "confirmed", "the earlier entry is unchanged");
  assert.match(
    verdictError(
      R1,
      lead,
      { evidence: ["a:1"], verdict: "confirmed" },
      Ledger.make({ entries: [R1], notes: [] })
    ) ?? "",
    /needs directorate_compliance/u
  );
});

test("duplicates: merged claims never raise a verified severity; orphans stay unresolved", () => {
  const F1 = entry("F1", {
    status: "confirmed",
    verdicts: [
      Verdict.make({
        at: T0,
        by: refuter,
        evidence: ["a:1"],
        rationale: "",
        severity: "minor",
        verdict: "confirmed",
      }),
    ],
  });

  const F2 = entry("F2", {
    severity: "blocking",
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

  const F3 = entry("F3", { status: "refuted" });

  const F4 = entry("F4", {
    status: "duplicate",
    verdicts: [
      Verdict.make({
        at: T0,
        by: lead,
        evidence: ["a:1"],
        of: EntryIdSchema.make("F3"),
        rationale: "",
        verdict: "duplicate",
      }),
    ],
  });

  const ledger: Ledger = Ledger.make({ entries: [F1, F2, F3, F4], notes: [] });
  assert.equal(currentSeverity(F1), "minor");
  assert.deepEqual(
    unresolved(ledger).map((e) => e.id),
    ["F4"]
  );

  const seal = bareSeal({ createdAt: T0, deadline: T0 });

  const md = renderReport({ ledger, reasons: [], seal, status: "complete" });
  assert.match(
    md,
    /Directorate Directive: <Minor Revisions\/Tolerated with Notes>/u
  );
  assert.match(
    md,
    /merged claims of higher severity \(unverified\): F2 blocking/u
  );
});

test("render: one bulk disposition's note appears once, its files capped, and the Directive stays under the output limit", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// x\n`);
  const sealed = await local(dir);
  const first = present(sealed.regions[0]);
  const note = `Generated fixtures; skimmed for shape only. ${"x".repeat(600)}`;

  const seal = Seal.make({
    ...sealed,
    regions: Array.from({ length: 200 }, (_, i) =>
      Region.make({
        ...first,
        disposition: "skimmed",
        file: `src/gen/f${i % 50}.ts`,
        id: `r${i}`,
        newEnd: 10 * i + 5,
        newStart: 10 * i + 1,
        note,
      })
    ),
  });

  const out = renderReport({
    ledger: emptyLedger,
    seal,
    ...assess(seal, emptyLedger, {}, "normal"),
  });

  assert.equal(out.split(note).length, 2);
  assert.match(
    out,
    /- skimmed only: Generated fixtures[^\n]*`src\/gen\/f0\.ts` lines 1-5, 501-505, 1001-1005, 1501-1505;[^\n]*; and 30 more files\n/u
  );
  assert.ok(Buffer.byteLength(out) < OUTPUT_MAX_BYTES);
  assert.ok(out.split("\n").length < OUTPUT_MAX_LINES);
  assert.match(out, /Export this review/u);
});

test("assess and render: skips make it partial; orphan duplicates count; refuted important candidates are listed", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// x\n`);
  const sealed = await local(dir);

  const skipped = regions(sealed, () => ({
    disposition: "skipped",
    note: "out of time",
  }));

  const a = assess(skipped, emptyLedger, {}, "normal");
  assert.equal(a.status, "partial");
  assert.match(
    renderReport({ ledger: emptyLedger, seal: skipped, ...a }),
    /<Provisional\/Incomplete> — No Confirmed Issues[\s\S]*skipped: out of time/u
  );
  const seal = regions(sealed, () => ({ ownerRead: true }));

  const ledger: Ledger = Ledger.make({
    entries: [
      entry("F1", {
        brief: "Check `source`.\n\n- Keep the original scope.",
        severity: "important",
        status: "confirmed",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/math.ts:2"],
            rationale: "r",
            severity: "blocking",
            verdict: "confirmed",
          }),
        ],
      }),
      entry("F2"),
      entry("F3", {
        severity: "important",
        status: "refuted",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/math.ts:1"],
            rationale: "guarded by caller",
            verdict: "refuted",
          }),
        ],
      }),
      entry("F4", {
        status: "duplicate",
        verdicts: [
          Verdict.make({
            at: T0,
            by: lead,
            evidence: ["src/math.ts:2"],
            of: EntryIdSchema.make("F3"),
            rationale: "",
            verdict: "duplicate",
          }),
        ],
      }),
      entry("F5", { severity: "important", status: "confirmed" }),
    ],
    notes: [
      Note.make({
        at: T0,
        by: lead,
        kind: "unanswered",
        text: "security auditor timed out",
      }),
    ],
  });

  const b = assess(seal, ledger, {}, "normal");
  assert.match(b.reasons.join(","), /2 leads unverified/u);
  const md = renderReport({ ledger, seal, ...b });
  assert.match(
    md,
    /\*\*Directorate Directive: <Hold\/Blocking — Do Not Merge>\*\* · status: \*\*partial\*\*/u
  );
  assert.match(md, /### Unverified Leads[\s\S]*title F2[\s\S]*title F4/u);
  assert.ok(
    md.includes(
      "   - **Technical brief:**\n\n     Check `source`.\n\n     - Keep the original scope.\n\n2. **[Important] title F5**"
    )
  );
  assert.doesNotMatch(md, /<\/?(?:details|summary)>/u);
  assert.match(
    md,
    /### Refuted blocking\/important candidates \(cleared by Compliance\)[\s\S]*title F3[\s\S]*guarded by caller/u
  );
  assert.equal(assess(seal, emptyLedger, {}, "normal").status, "complete");
  assert.equal(
    assess(seal, emptyLedger, { unverified: "gh failed" }, "normal").status,
    "partial"
  );
  assert.equal(
    assess(seal, emptyLedger, { stale: ["a"] }, "normal").status,
    "stale"
  );
});

// ---------- sealed search and history ----------
test("grepSealed: sealed head for commit targets, hides secrets, translates \\|", async () => {
  const dir = repo({
    ".env": "needle=secret\n",
    "src/a.ts": "const needle = 1\nconst pin = 2\n",
  });

  write(dir, "src/a.ts", "const other = 1\n");

  const seal = await run(
    createSeal({
      mode: "default",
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
      mode: "default",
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
  await assert.rejects(
    run(
      history(seal, { kind: "show", path: "config/master.key", rev: "HEAD" })
    ),
    /withheld/u
  );
  await assert.rejects(
    run(history(seal, { kind: "show", rev: "--output=/tmp/x" })),
    /Invalid revision/u
  );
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
        mode: "full",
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
    assert.ok(
      await run(checkQuote(s, at("src/keep.ts", 2), "export const two = 2"))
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
      mode: "default",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  await assert.rejects(
    run(history(seal, { kind: "show", path: "config", rev: "HEAD" })),
    /not a file/u
  );
  await assert.rejects(
    run(history(seal, { kind: "show", path: "config/*", rev: "HEAD" })),
    /not a file/u
  );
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

test("lead cannot launder severity through duplicates; refuting a target reopens its duplicates", () => {
  const F1 = entry("F1", {
    status: "confirmed",
    verdicts: [
      Verdict.make({
        at: T0,
        by: lead,
        evidence: ["a:1"],
        rationale: "",
        severity: "minor",
        verdict: "confirmed",
      }),
    ],
  });

  const F2 = entry("F2", { raisedBy: lead, severity: "blocking" });
  const ledger: Ledger = Ledger.make({ entries: [F1, F2], notes: [] });
  assert.match(
    verdictError(
      F2,
      lead,
      { evidence: ["a:1"], of: EntryIdSchema.make("F1"), verdict: "duplicate" },
      ledger
    ) ?? "",
    /hide the higher claim/u
  );
  const F3 = entry("F3", { severity: "important" });

  const F4 = entry("F4", {
    status: "duplicate",
    verdicts: [
      Verdict.make({
        at: T0,
        by: refuter,
        evidence: ["a:1"],
        of: EntryIdSchema.make("F3"),
        rationale: "",
        verdict: "duplicate",
      }),
    ],
  });

  const r = decide(
    Ledger.make({ entries: [F3, F4], notes: [] }),
    Entry.make({ ...F3, status: "refuted" })
  );

  assert.deepEqual(r.reopened, ["F4"]);
  assert.deepEqual(
    r.ledger.entries.map((e) => e.status),
    ["refuted", "open"]
  );
  assert.deepEqual(
    decide(
      Ledger.make({ entries: [F3, F4], notes: [] }),
      Entry.make({ ...F3, status: "confirmed" })
    ).reopened,
    [],
    "only a refutation reopens them"
  );
});

test("refuting the end of a duplicate chain reopens every duplicate merged into it", () => {
  const F1 = entry("F1");

  const F2 = entry("F2", {
    status: "duplicate",
    verdicts: [duplicateOf("F1")],
  });

  const F3 = entry("F3", {
    status: "duplicate",
    verdicts: [duplicateOf("F2")],
  });

  const r = decide(
    Ledger.make({ entries: [F1, F2, F3], notes: [] }),
    Entry.make({ ...F1, status: "refuted" })
  );

  assert.deepEqual(r.reopened, ["F2", "F3"]);
  assert.deepEqual(
    r.ledger.entries.map((e) => e.status),
    ["refuted", "open", "open"]
  );
  assert.deepEqual(
    r.ledger.entries.slice(1).map((e) => e.history?.map((v) => v.of)),
    [["F1"], ["F2"]],
    "each keeps its duplicate verdict in its history"
  );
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

test("render: a failed Auditor on a missing Seat's model is still reported", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// x\n`);
  const sealed = await local(dir);

  const seal = Seal.make({
    ...sealed,
    children: [
      new Dispatch({
        agent: "directorate_auditor",
        call: CallIdSchema.make("a1"),
        model: "other/gamma",
        prompt: "seal: x\nquestion: is div ever called with 0?",
        startedAt: T0,
        status: "failed",
      }),
    ],
    panel: ["other/gamma"],
  });

  const md = renderReport({
    ledger: emptyLedger,
    seal,
    ...assess(seal, emptyLedger, {}, "normal"),
  });

  assert.match(
    md,
    /- directorate_auditor did not complete: is div ever called with 0\?/u
  );
  assert.match(md, /- Directorate Seat gamma: never launched/u);
});
