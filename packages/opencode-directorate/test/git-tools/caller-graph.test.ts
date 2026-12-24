import { test } from "bun:test";
import assert from "node:assert/strict";

import { Struct, DateTime, Effect, Path } from "effect";

import { Ledger } from "../../src/ledger/entry.ts";
import {
  exportSignatures,
  importSpecifiers,
  isCodeFile,
  resolveImport,
} from "../../src/seal/caller-graph.ts";
import { markShown, Shown } from "../../src/seal/coverage.ts";
import {
  ContentHashSchema,
  DeltaNode,
  FileDelta,
} from "../../src/seal/graph.ts";
import { mapSeal } from "../../src/seal/map.ts";
import { Seal } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { recheckSeal } from "../capture-fixtures.ts";
import { writeText, writeTree } from "../effect-test.ts";
import {
  at,
  captureLocal,
  confirmedBy,
  entry,
  g,
  lead,
  leadOf,
  refuter,
  scopedReviewTest,
  scratchRepo,
} from "../review-support.ts";

const T0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

test("import specifiers: static, type-only, re-exported, dynamic, and required modules, once each in source order", () => {
  assert.deepEqual(
    importSpecifiers(
      [
        'import { login } from "./auth.ts"',
        'import type { User } from "../types.js"',
        'import "./side-effect"',
        'export * from "./re"',
        'export { db } from "./db.ts"',
        'const lazy = await import("./lazy")',
        'const legacy = require("./legacy.cjs")',
        'import { login as again } from "./auth.ts"',
        'export const from = "./not-an-import"',
      ].join("\n")
    ),
    [
      "./auth.ts",
      "../types.js",
      "./side-effect",
      "./re",
      "./db.ts",
      "./lazy",
      "./legacy.cjs",
    ]
  );
});

test("import resolution: relative specifiers find sealed files by extension, index, or emitted name; packages resolve to none", () => {
  const known = new Set([
    "src/auth.ts",
    "src/re/index.ts",
    "src/view.tsx",
    "lib/types.ts",
  ]);

  assert.deepEqual(
    [
      "./auth.ts",
      "./auth",
      "./auth.js",
      "./re",
      "./view.jsx",
      "../lib/types",
      "effect",
      "#seal/x.ts",
      "./missing",
    ].map((specifier) => resolveImport("src/db.ts", specifier, known)),
    [
      "src/auth.ts",
      "src/auth.ts",
      "src/auth.ts",
      "src/re/index.ts",
      "src/view.tsx",
      "lib/types.ts",
      undefined,
      undefined,
      undefined,
    ]
  );
  assert.ok(isCodeFile("src/a.mts"));
  assert.ok(!isCodeFile("README.md"));
});

test("[case:caller-graph-outside-root] a relative specifier that climbs above the repository root resolves to none, not a same-named sealed file", () => {
  assert.equal(
    resolveImport("src/a.ts", "../../lib/b", new Set(["lib/b.ts"])),
    undefined,
    "[assert:outside-root-none] src/../../lib/b is outside the repository"
  );
  assert.equal(
    resolveImport("src/a.ts", "../lib/b", new Set(["lib/b.ts"])),
    "lib/b.ts"
  );
});

test("[case:caller-graph-object-return] a function's object return type is part of its head, so changing it moves the signature", () => {
  const before =
    "export function point(): { x: number } {\n  return { x: 1 }\n}\n";

  assert.deepEqual(exportSignatures(before), [
    "export function point(): { x: number }",
  ]);
  assert.notDeepEqual(
    exportSignatures(before.replace("x: number }", "x: string }")),
    exportSignatures(before),
    "[assert:object-return-moves] a changed return type is a changed signature"
  );
});

test("an overload whose object return type ends the statement is kept whole", () => {
  assert.deepEqual(
    exportSignatures("export function point(): { x: number }\n"),
    ["export function point(): { x: number }"]
  );
});

test("[case:caller-graph-truncated] a declaration longer than the statement limit stands for the whole file, so a late member moves the signature", () => {
  const members = Array.from({ length: 45 }, (_, i) => `  m${i}: string`);
  const before = ["export interface Wide {", ...members, "}", ""].join("\n");

  assert.deepEqual(exportSignatures(before), [before]);
  assert.notDeepEqual(
    exportSignatures(before.replace("m44: string", "m44: number")),
    exportSignatures(before),
    "[assert:late-member-moves] a member past the limit is not proven unchanged"
  );
});

test("export signatures keep a function's head, an arrow's parameters, and other exports whole; body edits leave them unchanged", () => {
  const before = [
    "export function f(a: { x: number }, b = 2): string {",
    '  return "{"',
    "}",
    "export const login = (user: string) => user.length > 0",
    "export const g = async (",
    "  a: string,",
    ") =>",
    "  a + 1",
    "export const MAX = 5",
    "export interface I {",
    "  a: string",
    "}",
    "const internal = 1",
  ].join("\n");

  assert.deepEqual(exportSignatures(before), [
    "export const MAX = 5",
    "export const g = async ( a: string, ) =>",
    "export const login = (user: string) =>",
    "export function f(a: { x: number }, b = 2): string",
    "export interface I { a: string }",
  ]);

  const bodiesOnly = before
    .replace('return "{"', 'return "}"')
    .replace("user.length > 0", "user.length > 3")
    .replace("a + 1", "a + 2")
    .replace("const internal = 1", "const internal = 2");

  assert.deepEqual(exportSignatures(bodiesOnly), exportSignatures(before));

  for (const breaking of [
    before.replace("(user: string)", "(user: string, strict: boolean)"),
    before.replace("b = 2): string", "b = 2): number"),
    before.replace("MAX = 5", "MAX = 6"),
    before.replace("  a: string\n}", "  a: number\n}"),
  ]) {
    assert.notDeepEqual(exportSignatures(breaking), exportSignatures(before));
  }
});

const NODE_ID = SealIdSchema.make("directorate-20260101000000-0b0b0b");

/** A lineage node over `files` (path → content hash), with `exports` hashes and `imports` edges. */
const node = (
  files: Readonly<Record<string, string>>,
  exports: Readonly<Record<string, string>>,
  imports: Readonly<Record<string, readonly string[]>> = {}
) =>
  DeltaNode.make({
    baseSha: "base",
    depth: 0,
    exports: Object.fromEntries(
      Object.entries(exports).map(([p, h]) => [p, ContentHashSchema.make(h)])
    ),
    files: Object.fromEntries(
      Object.entries(files).map(([p, h]) => [p, ContentHashSchema.make(h)])
    ),
    headSha: "head",
    id: NODE_ID,
    imports,
    postImage: "commit",
    root: NODE_ID,
  });

const BEFORE = node(
  { "src/auth.ts": "a1", "src/db.ts": "d1", "src/ui.ts": "u1" },
  { "src/auth.ts": "login(user)", "src/db.ts": "db", "src/ui.ts": "ui" },
  { "src/db.ts": ["src/auth.ts"] }
);

test("an implementation-only edit to a callee moves no signature and stales no caller", () => {
  assert.deepEqual(
    node(
      { "src/auth.ts": "a2", "src/db.ts": "d1", "src/ui.ts": "u1" },
      { "src/auth.ts": "login(user)", "src/db.ts": "db", "src/ui.ts": "ui" },
      { "src/db.ts": ["src/auth.ts"] }
    ).deltaFrom(BEFORE),
    FileDelta.make({
      cached: ["src/db.ts", "src/ui.ts"],
      callerStale: [],
      dropped: [],
      fresh: ["src/auth.ts"],
      signatureMoved: [],
    })
  );
});

test("a callee removed from the change stales its unchanged caller", () => {
  assert.deepEqual(
    node(
      { "src/db.ts": "d1", "src/ui.ts": "u1" },
      { "src/db.ts": "db", "src/ui.ts": "ui" }
    ).deltaFrom(BEFORE),
    FileDelta.make({
      cached: ["src/db.ts", "src/ui.ts"],
      callerStale: ["src/db.ts"],
      dropped: ["src/auth.ts"],
      fresh: [],
      signatureMoved: ["src/auth.ts"],
    })
  );
});

const AUTH = "export const login = (user: string) => user.length > 0\n";

const DB =
  'import { login } from "./auth.ts"\nexport const db = (u: string) => login(u)\n';

const UI = "const ui = 1\n";

const reportedAfterReading = (seal: Seal) =>
  Seal.make(
    Struct.assign(
      markShown(
        seal,
        seal.regions.map((r) =>
          Shown.make({ complete: true, id: r.id, next: 0 })
        ),
        leadOf(seal)
      ),
      { reportedAt: T0 }
    )
  );

const receipts = (seal: Seal) =>
  Object.fromEntries(
    [...Map.groupBy(seal.regions, (r) => r.file)].map(([file, regions]) => [
      file,
      regions.map((r) => (r.awaitsOwnerReview ? "unread" : "inherited")),
    ])
  );

const recheckAfterAuthEdit = Effect.fnUntraced(function* recheckAfterAuthEdit(
  auth: string
) {
  const path = yield* Path.Path;

  const dir = yield* scratchRepo({
    "src/auth.ts": "export const login = () => true\n",
    "src/db.ts": "export const db = 0\n",
    "src/ui.ts": "export const ui = 0\n",
  });

  yield* writeTree(dir, {
    "src/auth.ts": AUTH,
    "src/db.ts": DB,
    "src/ui.ts": UI,
  });

  const c1 = reportedAfterReading(yield* captureLocal(dir));

  assert.deepEqual(c1.delta?.imports, { "src/db.ts": ["src/auth.ts"] });

  const ledger = Ledger.make({
    entries: [
      entry("F1", {
        anchor: at("src/db.ts", 2),
        evidence: ["src/db.ts:2"],
        quote: "export const db = (u: string) => login(u)",
        severity: "important",
        status: "confirmed",
        verdicts: [confirmedBy(refuter, ["src/db.ts:2"])],
      }),
    ],
    notes: [],
  });

  g(dir, "add", "-A");
  g(dir, "commit", "-qm", "c1");
  yield* writeText(path.join(dir, "src/auth.ts"), auth);
  g(dir, "commit", "-qam", "c2");

  return yield* recheckSeal({ ledger, owner: lead, prior: c1 });
});

test(
  "a signature-breaking edit to auth.ts marks its unchanged caller db.ts caller-stale and reopens its finding, while ui.ts stays cached",
  scopedReviewTest(function* signatureBreaking() {
    const c2 = yield* recheckAfterAuthEdit(
      "export const login = (user: string, strict: boolean) => strict && user.length > 0\n"
    );

    assert.deepEqual(
      [c2.cache.fresh, c2.cache.signatureMoved, c2.cache.callerStale],
      [["src/auth.ts"], ["src/auth.ts"], ["src/db.ts"]]
    );
    assert.deepEqual(c2.files, ["src/auth.ts"], "db.ts itself did not change");
    assert.deepEqual(receipts(c2.seal), {
      "src/auth.ts": ["unread"],
      "src/db.ts": ["unread"],
      "src/ui.ts": ["inherited"],
    });
    assert.deepEqual(c2.reopened, ["F1"]);
    assert.deepEqual(
      mapSeal(c2.seal).files.map((f) => [f.path, f.publicApi]),
      [
        ["src/auth.ts", true],
        ["src/db.ts", true],
        ["src/ui.ts", false],
      ],
      "a file read whole with no export is not public API"
    );
    assert.match(
      c2.ledger.entries[0]?.staleReason ?? "",
      /src\/db\.ts, which imports code whose exported signature changed since .* \(src\/auth\.ts\)/u
    );
  })
);
