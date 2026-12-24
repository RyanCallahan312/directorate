import { afterEach, describe, test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import { Struct, DateTime, Effect, Option, Path, Result, Schema } from "effect";

import { Actor } from "../../src/agents/agent.ts";
import {
  DEPENDENCY_DIRS,
  exclusionReason,
  inScope,
  isSecret,
  scopeOf,
} from "../../src/exclusions.ts";
import { Entry, EntryIdSchema, Verdict } from "../../src/ledger/entry.ts";
import { LiveEntry } from "../../src/platform/git/worktree.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { encodeUtf8 } from "../../src/platform/utf8.ts";
import {
  inDependencyDir,
  insideRoot,
  looksBinary,
} from "../../src/seal/content.ts";
import {
  carryMarks,
  coverageSummary,
  dispose,
  markShown,
  nextRegions,
  Shown,
} from "../../src/seal/coverage.ts";
import {
  assemble,
  buildRegions,
  hunkHeader,
  onNewSide,
  onOldSide,
  patchLine,
} from "../../src/seal/diff.ts";
import { depsOf } from "../../src/seal/evidence.ts";
import { Current } from "../../src/seal/freshness.ts";
import {
  ContentHashSchema,
  DeltaNode,
  NO_EXPORTS,
  unreadExports,
} from "../../src/seal/graph.ts";
import { mapSeal } from "../../src/seal/map.ts";
import {
  OUTPUT_MAX_BYTES,
  OUTPUT_MAX_LINES,
} from "../../src/seal/page-budget.ts";
import { RawDiff } from "../../src/seal/raw-diff.ts";
import { pageRegions } from "../../src/seal/region-page.ts";
import {
  Anchor,
  Changes,
  FileEntry,
  readerOf,
  Region,
} from "../../src/seal/region.ts";
import { LineRef } from "../../src/seal/repo-path.ts";
import { endsPair } from "../../src/seal/resolved-ends.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { PinnedEnds, TargetMismatch } from "../../src/seal/target-parity.ts";
import { Target } from "../../src/seal/target.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const coverageRegion = (id: string, fields: Partial<Region> = {}) =>
  Region.make({
    file: "file.ts",
    id,
    newEnd: 3,
    newStart: 1,
    patchEnd: 4,
    patchStart: 2,
    readBy: [],
    ...fields,
  });

const leadSession = SessionIdSchema.make("ses_lead");
const scoutSession = SessionIdSchema.make("ses_scout");

test("coverage keeps reader receipts separate from owner obligations and coerces only unread reviewed regions", () => {
  const seal = bareSeal({
    regions: ["a", "b", "c"].map((id) => coverageRegion(id)),
  });

  const owner = readerOf(leadSession, seal.ownerSession);
  const scout = readerOf(scoutSession, seal.ownerSession);

  const scouted = markShown(
    seal,
    [
      Shown.make({ complete: true, id: "a", next: 0 }),
      Shown.make({ complete: false, id: "b", next: 4 }),
      Shown.make({ complete: true, id: "c", missing: true, next: 0 }),
    ],
    scout
  );

  assert.deepEqual(
    scouted.regions.map((r) => [r.readBy, r.offsets, r.ownerRead]),
    [
      [[scoutSession], undefined, undefined],
      [[], { [scoutSession]: 4 }, undefined],
      [[], undefined, undefined],
    ]
  );
  assert.deepEqual(
    nextRegions(scouted, owner, {}).picked.map((r) => r.id),
    ["a", "b", "c"]
  );
  assert.deepEqual(
    nextRegions(scouted, scout, {}).picked.map((r) => r.id),
    ["b", "c"]
  );

  const disposed = dispose(scouted, ["b", "a", "c"], "reviewed", "assessed");

  assert.deepEqual(disposed.coerced, ["b", "c"]);
  assert.equal(
    dispose(disposed.seal, ["b", "a", "c"], "reviewed", "assessed").seal,
    disposed.seal
  );
  assert.equal(
    dispose(disposed.seal, [], "reviewed", "assessed").seal,
    disposed.seal
  );
  assert.deepEqual(
    disposed.seal.regions.map((r) => [r.disposition, r.note]),
    [
      ["reviewed", "assessed"],
      ["skimmed", "assessed"],
      ["skimmed", "assessed"],
    ]
  );
  const summary = coverageSummary(disposed.seal);

  assert.deepEqual(
    [summary.assessed, summary.read, summary.unread.length],
    [1, 1, 0]
  );

  const ownerPage = [Shown.make({ complete: true, id: "a", next: 0 })];

  const owned = markShown(scouted, ownerPage, owner);
  assert.equal(markShown(owned, ownerPage, owner), owned);
  assert.equal(markShown(owned, [], owner), owned);

  assert.deepEqual(
    owned.regions.map((r) => [r.isRead, r.readBy]),
    [
      [true, [scoutSession, "owner"]],
      [false, []],
      [false, []],
    ]
  );
  assert.equal(
    dispose(owned, ["a"], "skipped", "not assessed").seal.regions[0]?.isRead,
    false
  );
});

test("inherited receipts stay inherited until the owner reads or disposes the region; coverage splits fresh, inherited, context-limited, and excluded", () => {
  const origin = SealIdSchema.make("directorate-20251231000000-eeeeee");

  const earlier = bareSeal({
    id: origin,
    regions: [
      coverageRegion("kept", { key: "k1", ownerRead: true, readBy: ["owner"] }),
      coverageRegion("assessed", {
        disposition: "reviewed",
        key: "k2",
        readBy: [scoutSession],
      }),
    ],
  });

  const carried = carryMarks(
    bareSeal({
      files: [
        FileEntry.make({
          added: 1,
          excluded: "binary",
          path: "img.png",
          removed: 0,
          status: "binary",
        }),
      ],
      regions: [
        coverageRegion("kept", { key: "k1" }),
        coverageRegion("assessed", { key: "k2" }),
        coverageRegion("partial", { key: "k3" }),
        coverageRegion("fresh", { key: "k4" }),
      ],
    }),
    earlier,
    (prior) => prior.isRead
  );

  assert.deepEqual(
    carried.regions.map((r) => r.inherited),
    [origin, origin, undefined, undefined]
  );

  const owner = readerOf(leadSession, carried.ownerSession);

  const shown = markShown(
    carried,
    [
      Shown.make({ complete: false, id: "partial", next: 3 }),
      Shown.make({ complete: true, id: "fresh", next: 0 }),
    ],
    owner
  );

  const summary = coverageSummary(shown);

  assert.deepEqual(
    [
      summary.fresh,
      summary.inherited.map((r) => r.id),
      summary.contextLimited.map((r) => r.id),
      summary.excluded.map((f) => f.path),
      summary.read,
    ],
    [1, ["kept", "assessed"], ["partial"], ["img.png"], 3]
  );

  const reread = markShown(
    shown,
    [Shown.make({ complete: true, id: "kept", next: 0 })],
    owner
  );

  assert.equal(reread.regions[0]?.inherited, undefined);
  assert.equal(
    markShown(
      shown,
      [Shown.make({ complete: true, id: "kept", next: 0 })],
      readerOf(scoutSession, shown.ownerSession)
    ).regions[0]?.inherited,
    origin,
    "another reader's receipt does not refresh the owner's inherited one"
  );
  assert.equal(
    dispose(shown, ["assessed"], "reviewed", "re-assessed").seal.regions[1]
      ?.inherited,
    undefined
  );

  const again = carryMarks(
    bareSeal({
      id: SealIdSchema.make("directorate-20260102000000-ffffff"),
      regions: [coverageRegion("kept", { key: "k1" })],
    }),
    shown,
    (prior) => prior.isRead
  );

  assert.equal(
    again.regions[0]?.inherited,
    origin,
    "a receipt inherited twice names the review that read it"
  );
});

test("the 600-line chunk counts both geometries in seal order and reports only explicit omissions", () => {
  const first = coverageRegion("a", {
    newEnd: 400,
    patchEnd: 0,
    patchStart: 0,
  });

  const second = coverageRegion("b", { patchEnd: 201 });
  const third = coverageRegion("c", { file: "another.ts" });
  const picked = [first, second];
  const seal = bareSeal({ regions: [...picked, third] });
  const owner = readerOf(leadSession, seal.ownerSession);

  assert.deepEqual(
    nextRegions(seal, owner, { file: "another.ts", ids: ["c", "b", "a"] }),
    {
      omitted: ["c"],
      picked,
    }
  );
  assert.deepEqual(nextRegions(seal, owner, {}), { omitted: [], picked });
  assert.deepEqual(
    nextRegions(
      bareSeal({
        regions: [coverageRegion("large", { patchEnd: 602 }), third],
      }),
      owner,
      {}
    ).picked.map((r) => r.id),
    ["large"]
  );
});

test("carry pairs all occurrences of nonempty equal-count keys before keeping receipts and never copies offsets", () => {
  const earlier = bareSeal({
    regions: [
      coverageRegion("unread", { key: "dup" }),
      coverageRegion("read", {
        disposition: "reviewed",
        key: "dup",
        note: "verified",
        offsets: { owner: 8 },
        ownerRead: true,
        readBy: ["owner"],
      }),
      coverageRegion("empty", { key: "", ownerRead: true }),
      coverageRegion("absent", { ownerRead: true }),
      coverageRegion("unique", { key: "changed-count", ownerRead: true }),
    ],
  });

  const captured = bareSeal({
    regions: [
      coverageRegion("one", { key: "dup" }),
      coverageRegion("empty-next", { key: "" }),
      coverageRegion("count-1", { key: "changed-count" }),
      coverageRegion("two", { key: "dup", newStart: 2, offsets: { owner: 3 } }),
      coverageRegion("absent-next"),
      coverageRegion("count-2", { key: "changed-count" }),
    ],
  });

  const inspected: string[] = [];

  const result = carryMarks(captured, earlier, (prior) => {
    inspected.push(prior.id);

    return prior.isRead;
  });

  assert.deepEqual(inspected, ["unread", "read"]);
  assert.deepEqual(
    result.regions.map((r) => [r.id, r.ownerRead]),
    [
      ["one", undefined],
      ["empty-next", undefined],
      ["count-1", undefined],
      ["two", true],
      ["absent-next", undefined],
      ["count-2", undefined],
    ]
  );
  const carried = result.regions.find((r) => r.id === "two");

  assert.deepEqual(
    [
      carried?.disposition,
      carried?.note,
      carried?.readBy,
      carried?.offsets,
      carried?.newStart,
    ],
    ["reviewed", "verified", ["owner"], { owner: 3 }, 2]
  );
});

const decodeRaw = Schema.decodeSync(RawDiff);

test("Git raw-and-patch transport refuses encoding even an empty file list", () => {
  assert.deepEqual(decodeRaw(""), []);
  assert.throws(
    () => Schema.encodeSync(RawDiff)([]),
    /The Directorate never writes git's raw diff format/u
  );
});

test("hunk headers: old and new starts, with or without counts; anything else is not one", () => {
  assert.deepEqual(hunkHeader("@@ -12,7 +14,9 @@ function f() {"), {
    newStart: 14,
    oldStart: 12,
  });
  assert.deepEqual(hunkHeader("@@ -1 +1 @@"), { newStart: 1, oldStart: 1 });
  assert.deepEqual(hunkHeader("@@ -0,0 +1,3 @@"), {
    newStart: 1,
    oldStart: 0,
  });
  assert.equal(hunkHeader("+@@ -1 +1 @@"), undefined);
  assert.equal(hunkHeader("diff --git a/x b/x"), undefined);
});

test("patch lines: added, removed, and context lines count on their sides; anything else on neither", () => {
  const kinds = ["+a", "-b", " c", "\\ No newline at end of file", ""].map(
    patchLine
  );

  assert.deepEqual(kinds, ["added", "removed", "context", "other", "other"]);
  assert.deepEqual(kinds.map(onNewSide), [true, false, true, false, false]);
  assert.deepEqual(kinds.map(onOldSide), [false, true, true, false, false]);
});

test("raw diff: rename and copy records name both paths; a typechange owns two patch sections", () => {
  const patch = [
    "diff --git a/old.ts b/new.ts",
    "similarity index 90%",
    "rename from old.ts",
    "rename to new.ts",
    "diff --git a/src.ts b/copy.ts",
    "similarity index 75%",
    "copy from src.ts",
    "copy to copy.ts",
    "diff --git a/link b/link",
    "deleted file mode 120000",
    "diff --git a/link b/link",
    "new file mode 100644",
    "",
  ].join("\n");

  const records = [
    ":100644 100644 1 2 R090",
    "old.ts",
    "new.ts",
    ":100644 100644 1 3 C075",
    "src.ts",
    "copy.ts",
    ":120000 100644 4 5 T",
    "link",
  ];

  const pieces = decodeRaw([...records, "", patch].join("\0"));

  assert.deepEqual(
    pieces.map((p) => [p.code, p.oldPath, p.path, p.lines.length]),
    [
      ["R", "old.ts", "new.ts", 4],
      ["C", "src.ts", "copy.ts", 4],
      ["T", undefined, "link", 4],
    ]
  );
  assert.deepEqual(pieces[2]?.lines, [
    "diff --git a/link b/link",
    "deleted file mode 120000",
    "diff --git a/link b/link",
    "new file mode 100644",
  ]);

  // A typechange with one section disagrees with its record.
  assert.throws(
    () =>
      decodeRaw(
        [
          ":120000 100644 4 5 T",
          "link",
          "",
          "diff --git a/link b/link\nnew file mode 100644\n",
        ].join("\0")
      ),
    /git listed 2 patch sections but wrote 1/u
  );
});

test("regions: a hunk longer than a chunk splits with continuous old and new line numbers", async () => {
  const adds = Array.from({ length: 500 }, (_, i) => `+add ${i}`);

  const lines = [
    "diff --git a/f.ts b/f.ts",
    "index 1..2 100644",
    "--- a/f.ts",
    "+++ b/f.ts",
    "@@ -10,3 +10,502 @@",
    " before",
    "-old",
    ...adds,
    " after",
  ];

  const { files, text } = assemble([{ code: "M", lines, path: "f.ts" }]);

  const regions = await runPromise(
    buildRegions(files, text).pipe(Effect.provide(NodeCrypto.layer))
  );

  assert.deepEqual(
    regions.map((r) => [
      r.patchStart,
      r.patchEnd,
      r.oldLine,
      r.newLine,
      r.newStart,
      r.newEnd,
    ]),
    [
      // The @@ line and 399 body lines: one context, one removal, 397 additions.
      [5, 404, 10, 10, 10, 407],
      // The other 103 additions and the trailing context line.
      [405, 508, 12, 408, 408, 511],
    ]
  );
  assert.ok(regions.every((r) => r.hunkStart === 5 && r.sectionStart === 1));
});

test("line refs: decode and encode round-trip, including a path with a colon", async () => {
  const decode = Schema.decodeUnknownEffect(LineRef);
  const encode = Schema.encodeEffect(LineRef);

  const refs = ["src/a:b.ts:3-7", "src/a.ts:12", "dir/x:1:3"];

  const decoded = await Promise.all(
    refs.map(async (r) => await runPromise(decode(r)))
  );

  assert.deepEqual(decoded, [
    { end: 7, path: "src/a:b.ts", start: 3 },
    { end: 12, path: "src/a.ts", start: 12 },
    { end: 3, path: "dir/x:1", start: 3 },
  ]);
  assert.deepEqual(
    await Promise.all(decoded.map(async (d) => await runPromise(encode(d)))),
    refs
  );

  assert.equal(
    await runPromise(encode({ end: 4, path: "a:b", start: 4 })),
    "a:b:4"
  );
});

test("a region's page charges UTF-8 bytes before allowing a second wide line", () => {
  const wide = "λ".repeat(11_000);

  const { shown, text } = pageRegions(
    [{ body: [wide, wide], id: "R1", offset: 0, title: "### R1" }],
    undefined,
    true
  );

  assert.deepEqual(
    shown.map(({ complete, next }) => [complete, next]),
    [[false, 1]]
  );
  assert.equal(
    text,
    `### R1\n${wide}\n[R1 continues: 1 more lines; call directorate_diff again with regions ["R1"] and from 2]`
  );
});

test("the exact UTF-8 page boundary includes the title and blank charge", () => {
  const title = "λ";
  const fitting = OUTPUT_MAX_BYTES - Buffer.byteLength(`${title}\n\nx\n\n`);

  for (const character of ["a", "λ", "€", "🙂"]) {
    const width = Buffer.byteLength(character);

    const boundary =
      character.repeat(Math.floor(fitting / width)) +
      "a".repeat(fitting % width);

    for (const over of ["", "a"]) {
      const body = ["x", `${boundary}${over}`];

      const { shown, text } = pageRegions(
        [{ body, id: "R1", offset: 0, title }],
        undefined,
        true
      );

      assert.deepEqual(
        shown.map(({ complete, next }) => [complete, next]),
        over ? [[false, 1]] : [[true, 0]]
      );
      assert.equal(
        text,
        over
          ? `${title}\nx\n[R1 continues: 1 more lines; call directorate_diff again with regions ["R1"] and from 2]`
          : `${title}\n${body.join("\n")}`
      );
    }
  }
});

test("page regions: the first region shows at least a line and alone takes start", () => {
  const two = pageRegions(
    [
      { body: ["a", "b", "c"], id: "R1", offset: 0, title: "### R1" },
      { body: ["x", "y"], id: "R2", offset: 1, title: "### R2" },
    ],
    1,
    false
  );

  assert.equal(
    two.text,
    "### R1 (continued from body line 2)\nb\nc\n\n### R2 (continued from body line 2)\ny"
  );
  assert.deepEqual(
    two.shown.map((s) => [s.id, s.complete, s.next]),
    [
      ["R1", true, 0],
      ["R2", true, 0],
    ]
  );

  // A missing region is noted and comes first, so start does not reach the next one.
  const missing = pageRegions(
    [
      { body: [], id: "R1", missing: true, offset: 0, title: "### R1" },
      { body: ["x", "y"], id: "R2", offset: 0, title: "### R2" },
    ],
    1,
    false
  );

  assert.match(missing.text, /^### R1\n\[content unavailable at the seal/u);
  assert.match(missing.text, /\n\n### R2\nx\ny$/u);
  assert.deepEqual(
    missing.shown.map((s) => [s.id, s.complete, s.missing === true]),
    [
      ["R1", false, true],
      ["R2", true, false],
    ]
  );

  // A single line too long for the page is still shown; nothing follows it.
  const huge = pageRegions(
    [
      { body: ["y".repeat(60_000)], id: "R1", offset: 0, title: "### R1" },
      { body: ["x"], id: "R2", offset: 0, title: "### R2" },
    ],
    undefined,
    false
  );

  assert.deepEqual(
    huge.shown.map((s) => [s.id, s.complete]),
    [["R1", true]]
  );
});

test("page regions: a region cut by the line budget continues, naming from on a reported seal", () => {
  const body = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
  const fits = OUTPUT_MAX_LINES - 2;

  const open = pageRegions(
    [
      { body, id: "R1", offset: 0, title: "### R1" },
      { body: ["x"], id: "R2", offset: 0, title: "### R2" },
    ],
    undefined,
    false
  );

  assert.deepEqual(
    open.shown.map((s) => [s.id, s.complete, s.next]),
    [["R1", false, fits]]
  );
  assert.ok(
    open.text.endsWith(
      `\n[R1 continues: ${2000 - fits} more lines; call directorate_diff again]`
    )
  );

  const reported = pageRegions(
    [{ body, id: "R1", offset: 0, title: "### R1" }],
    undefined,
    true
  );

  assert.ok(
    reported.text.endsWith(
      `call directorate_diff again with regions ["R1"] and from ${fits + 1}]`
    )
  );
});

test("readers: the owner session reads under the owner mark, any other under its session", () => {
  assert.deepEqual(
    readerOf(
      SessionIdSchema.make("ses_lead"),
      SessionIdSchema.make("ses_lead")
    ),
    { key: "owner", owner: true }
  );
  assert.deepEqual(
    readerOf(
      SessionIdSchema.make("ses_scout"),
      SessionIdSchema.make("ses_lead")
    ),
    {
      key: "ses_scout",
      owner: false,
    }
  );
});

test("changes: listed as shown, with the base move among the files or only why the target is out of reach", () => {
  assert.deepEqual(
    Changes.make({ baseMoved: true, files: ["b.ts", "a.ts"] }).listed,
    ["(base moved)", "a.ts", "b.ts"]
  );
  assert.deepEqual(Changes.make({ baseMoved: false, files: ["a.ts"] }).listed, [
    "a.ts",
  ]);
  assert.deepEqual(
    Changes.make({
      baseMoved: false,
      files: [],
      unfetched: "PR head moved to abc (not fetched)",
    }).listed,
    ["(PR head moved to abc (not fetched))"]
  );
});

test("descriptions: each commit-pair format re-pins to new ends; a working-tree one names none", () => {
  const mb = "a".repeat(40);
  const head = "b".repeat(40);
  const base2 = "c".repeat(40);
  const head2 = "d".repeat(40);

  const range = `main...HEAD (merge-base ${endsPair(mb, head)})`;
  const pr = `PR #7 "Fix (it)" main...topic (${endsPair(mb, head)}) https://x/pull/7`;
  const auto = `branch 2 commits ahead of main (merge-base ${endsPair(mb)})`;

  const repinned = (description: string) =>
    Current.make({
      baseSha: base2,
      fingerprint: "f",
      headSha: head2,
    }).describing(bareSeal({ description }));

  assert.equal(
    range,
    "main...HEAD (merge-base aaaaaaaaaa → bbbbbbbbbb)",
    "the stored format"
  );
  assert.equal(
    repinned(range),
    "main...HEAD (merge-base cccccccccc → dddddddddd)"
  );
  assert.equal(
    repinned(pr),
    'PR #7 "Fix (it)" main...topic (cccccccccc → dddddddddd) https://x/pull/7'
  );
  assert.equal(
    auto,
    "branch 2 commits ahead of main (merge-base aaaaaaaaaa → working tree)"
  );
  assert.equal(repinned(auto), auto);
});

test("live entries: a link's bare target, and nothing for other entries", () => {
  const link = LiveEntry.make({
    buf: encodeUtf8("symlink -> ../lib/a.ts\n"),
    mode: "link",
  });

  assert.ok(link.isLink);
  assert.deepEqual(link.linkTarget, encodeUtf8("../lib/a.ts"));
  assert.equal(link.gitMode, "120000");

  const file = LiveEntry.make({ buf: encodeUtf8("x\n"), mode: "file" });
  assert.ok(!file.isLink);
  assert.equal(file.linkTarget, undefined);
  assert.equal(LiveEntry.make({ mode: "absent" }).linkTarget, undefined);
});

test("content: binary bytes, and paths inside the repository root", () => {
  assert.ok(looksBinary(Uint8Array.of(0x41, 0, 0x42)));
  assert.ok(!looksBinary(encodeUtf8("plain text\n")));
  const late = new Uint8Array(8001).fill(0x41);
  late[8000] = 0;
  assert.ok(!looksBinary(late), "only the first 8,000 bytes are checked");

  const paths = Effect.runSync(
    Path.Path.use(Effect.succeed).pipe(Effect.provide(NodePath.layer))
  );

  assert.deepEqual(
    insideRoot(paths, "/repo", "/repo/node_modules/x/index.js"),
    Option.some("node_modules/x/index.js")
  );
  assert.deepEqual(insideRoot(paths, "/repo", "/repo"), Option.some(""));
  assert.ok(Option.isNone(insideRoot(paths, "/repo", "/elsewhere/x")));
  assert.ok(Option.isNone(insideRoot(paths, "/repo", "/")));
  assert.deepEqual(
    insideRoot(paths, "/repo", "/repo/..x"),
    Option.some("..x"),
    "a name starting with two dots stays inside"
  );
});

test("stored target and anchor paths retain legacy spellings; scope projection only drops roots and trailing slashes", () => {
  const paths = [
    ".",
    "",
    "./",
    "./src//",
    "sub/../keep",
    " src/ ",
    "src\\",
    "./src//",
  ];

  const target = { kind: "local", paths };

  const anchor = {
    endLine: 2,
    line: 1,
    path: "./src//name\\raw.ts",
    side: "new",
  };

  assert.deepEqual(
    Schema.encodeSync(Target)(Schema.decodeUnknownSync(Target)(target)),
    target
  );
  assert.deepEqual(
    Schema.encodeSync(Anchor)(Schema.decodeUnknownSync(Anchor)(anchor)),
    anchor
  );
  assert.equal(scopeOf(), undefined);
  assert.equal(scopeOf([".", "", "./", "///"]), undefined);
  assert.deepEqual(scopeOf(paths), [
    "./src",
    "sub/../keep",
    " src/ ",
    "src\\",
    "./src",
  ]);
  assert.ok(inScope("src", ["src"]));
  assert.ok(inScope("src/deep/a.ts", ["src"]));
  assert.ok(!inScope("src-old/a.ts", ["src"]));
  assert.ok(!inScope("src\\a.ts", ["src"]));
  assert.ok(inScope("src\\a.ts", []));
});

test("a dependency directory counts itself and its descendants; other paths do not", () => {
  for (const [path, dependency] of [
    ["node_modules", true],
    ["pkg/vendor", true],
    [".venv", true],
    ["node_modules/pkg/index.js", true],
    ["pkg/site-packages/mod", true],
    ["node_modulesish", false],
    ["src/vendor.ts", false],
    ["src/app.ts", false],
  ] as const) {
    assert.equal(inDependencyDir(path), dependency, path);
  }
});

test("universal secrecy is separate from diff-only exclusions and dependency directory eligibility", () => {
  const redacted = "[REDACTED] secret-like path: content withheld";
  const lock = "lockfile: review the manifest change instead";
  const generated = "generated or minified artifact";

  for (const [path, secret, reason, dependency] of [
    ["config/secrets.yaml", true, redacted, false],
    ["src/secrets.ts", false, undefined, false],
    ["fixtures/.ENV.Example", false, undefined, false],
    ["fixtures/.env.template.local", true, redacted, false],
    ["node_modules/pkg/.GiT/config", true, redacted, true],
    ["node_modules/pkg/.git/yarn.lock", true, redacted, true],
    ["node_modules/pkg/index.js", false, undefined, true],
    ["node_modulesish/pkg/index.js", false, undefined, false],
    ["vendor/pkg/yarn.lock", false, lock, true],
    ["pkg/bun.lockb", false, lock, false],
    ["pkg/CARGO.LOCK", false, undefined, false],
    ["pkg/client.min.css", false, generated, false],
    ["pkg/client.min.CSS", false, undefined, false],
    ["pkg/client.js.map.backup", false, undefined, false],
  ] as const) {
    assert.equal(isSecret(path), secret, path);
    assert.equal(exclusionReason(path), reason, path);
    assert.equal(DEPENDENCY_DIRS.test(path), dependency, path);
  }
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
  const lead = readerOf(leadSession, leadSession);

  assert.deepEqual(
    nextRegions(seal, lead, { file: "b.ts", ids: ["R3", "R1"] }),
    {
      omitted: ["R3"],
      picked: [one],
    }
  );
  assert.deepEqual(nextRegions(seal, lead, {}), {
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
  const reader = readerOf(leadSession, leadSession);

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
    updated.regions.map((r) => [r.offsets?.["owner"], r.readBy]),
    [
      [undefined, ["owner"]],
      [undefined, []],
      [1, []],
      [undefined, []],
    ]
  );

  assert.equal(updated.regions[1], seal.regions[1]);
  assert.equal(updated.regions[3], seal.regions[3]);
});

test("depsOf: the anchor and every path:line ref in the entry's and its verdicts' evidence, each path once; URLs and notes are not files", () => {
  const T0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

  const cited = Entry.make({
    anchor: Anchor.make({ endLine: 1, line: 1, path: "src/a.ts", side: "new" }),
    consequence: "Infinity",
    createdAt: T0,
    evidence: [
      "./src/b.ts:5",
      "src/a.ts:2",
      "https://example.com/c.ts:3",
      "none: searched",
    ],
    id: EntryIdSchema.make("F1"),
    kind: "defect",
    lens: "correctness",
    quote: "  return a / b",
    raisedBy: Actor.make({
      agent: "directorate_auditor",
      session: scoutSession,
    }),
    severity: "minor",
    status: "open",
    title: "title F1",
    trigger: "b=0",
    verdicts: [
      Verdict.make({
        at: T0,
        by: Actor.make({
          agent: "directorate_compliance",
          session: SessionIdSchema.make("ses_ref"),
        }),
        evidence: ["lib/d.ts:1-2", "./src/b.ts:7"],
        rationale: "",
        severity: "important",
        verdict: "confirmed",
      }),
    ],
  });

  assert.deepEqual([...depsOf(cited)].toSorted(), [
    "lib/d.ts",
    "src/a.ts",
    "src/b.ts",
  ]);
});

test("[case:map-export-evidence] the Change Map maps only changed files and labels public API only from positive export evidence", () => {
  const id = SealIdSchema.make("directorate-20260101000000-abcdef");

  const seal = bareSeal({
    delta: DeltaNode.make({
      baseSha: "base",
      depth: 0,
      exports: {
        "src/api.ts": ContentHashSchema.make("signatures"),
        "src/empty.ts": NO_EXPORTS,
        "src/unread.ts": unreadExports(id, "src/unread.ts"),
      },
      files: {},
      headSha: "head",
      id,
      postImage: "commit",
      root: id,
    }),
    files: [
      FileEntry.make({
        added: 3,
        path: "src/api.ts",
        removed: 1,
        status: "modified",
      }),
      FileEntry.make({
        added: 2,
        path: "src/empty.ts",
        removed: 0,
        status: "modified",
      }),
      FileEntry.make({
        added: 2,
        path: "src/unread.ts",
        removed: 0,
        status: "modified",
      }),
      FileEntry.make({
        added: 1,
        path: "src/notes.md",
        removed: 0,
        status: "modified",
      }),
      FileEntry.make({
        added: 0,
        path: "src/kept.ts",
        removed: 0,
        status: "unchanged",
      }),
    ],
    id,
  });

  assert.deepEqual(
    mapSeal(seal)
      .files.map((f) => [f.path, f.publicApi])
      .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
    [
      ["src/api.ts", true],
      ["src/empty.ts", false],
      ["src/notes.md", false],
      ["src/unread.ts", false],
    ],
    "[assert:api-label-positive] an empty or unreadable export list is no public API, and an unchanged whole-file path is not a changed file"
  );
});

describe("PinnedEnds.parity", () => {
  const earlier = PinnedEnds.make({
    baseSha: "b1",
    headSha: "h1",
    postImage: "commit",
    repo: "/repo",
  });

  test("the same ends", () => {
    assert.deepEqual(
      earlier.parity(PinnedEnds.make(Struct.assign(earlier, {}))),
      Result.succeed("same")
    );
  });

  test("a head that moved", () => {
    assert.deepEqual(
      earlier.parity(
        PinnedEnds.make(Struct.assign(earlier, { headSha: "h2" } as const))
      ),
      Result.succeed("advanced")
    );
  });

  test("a base that moved", () => {
    assert.deepEqual(
      earlier.parity(
        PinnedEnds.make(Struct.assign(earlier, { baseSha: "b2" } as const))
      ),
      Result.succeed("advanced")
    );
  });

  test("another repository", () => {
    assert.deepEqual(
      earlier.parity(
        PinnedEnds.make(Struct.assign(earlier, { repo: "/other" } as const))
      ),
      Result.fail(
        new TargetMismatch({
          message:
            "The re-check target is in /other, not /repo. Start a new review instead.",
        })
      )
    );
  });

  test("a working tree after a commit", () => {
    assert.deepEqual(
      earlier.parity(
        PinnedEnds.make(
          Struct.assign(earlier, { postImage: "worktree" } as const)
        )
      ),
      Result.fail(
        new TargetMismatch({
          message:
            "The earlier review sealed a commit; this target seals the working tree. Its reads and findings cannot carry across: start a new review instead.",
        })
      )
    );
  });
});
