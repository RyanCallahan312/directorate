import { test } from "bun:test";
import assert from "node:assert/strict";

import { DateTime, Path } from "effect";

import { Ledger } from "../../src/ledger/entry.ts";
import { Records } from "../../src/records/records.ts";
import { checkQuote, readable } from "../../src/seal/content.ts";
import { coverageSummary, markShown, Shown } from "../../src/seal/coverage.ts";
import { Seal } from "../../src/seal/record.ts";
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

const AUTH_A1 = "export const login = (user: string) => user.length > 0\n";
const AUTH_A2 = "export const login = (user: string) => user.length > 3\n";
const DB_B1 = 'import { login } from "./auth.ts"\nexport const db = login\n';
const UI_C1 = "export const ui = 1\n";
const UI_C2 = "export const ui = 2\n";

/** The owner read every region of `files` in this pass, then filed the review. */
const readAndReported = (seal: Seal, files?: readonly string[]) =>
  Seal.make({
    ...markShown(
      seal,
      seal.regions
        .filter((r) => files === undefined || files.includes(r.file))
        .map((r) => Shown.make({ complete: true, id: r.id, next: 0 })),
      leadOf(seal)
    ),
    reportedAt: T0,
  });

const receipts = (seal: Seal) =>
  Object.fromEntries(
    [...Map.groupBy(seal.regions, (r) => r.file)].map(([file, regions]) => [
      file,
      regions.map((r) =>
        r.awaitsOwnerReview ? "unread" : (r.inherited ?? "fresh")
      ),
    ])
  );

test(
  "a re-check lineage caches unchanged files by content hash, reads changed ones fresh, and queues edits made during a pass as the next node",
  scopedReviewTest(function* lineage() {
    const path = yield* Path.Path;

    const dir = yield* scratchRepo({
      "src/auth.ts": "export const login = () => true\n",
      "src/db.ts": "export const db = 0\n",
      "src/ui.ts": "export const ui = 0\n",
    });

    yield* writeTree(dir, {
      "src/auth.ts": AUTH_A1,
      "src/db.ts": DB_B1,
      "src/ui.ts": UI_C1,
    });

    const c1 = readAndReported(yield* captureLocal(dir));

    assert.deepEqual(
      [c1.delta?.id, c1.delta?.parent, c1.delta?.root, c1.delta?.depth],
      [c1.id, undefined, c1.id, 0]
    );
    assert.deepEqual(Object.keys(c1.delta?.files ?? {}), [
      "src/auth.ts",
      "src/db.ts",
      "src/ui.ts",
    ]);

    const ledger = Ledger.make({
      entries: [
        entry("F1", {
          anchor: at("src/auth.ts", 1),
          evidence: ["src/auth.ts:1"],
          quote: AUTH_A1.trim(),
          severity: "important",
          status: "confirmed",
          verdicts: [confirmedBy(refuter, ["src/auth.ts:1"])],
        }),
      ],
      notes: [],
    });

    g(dir, "add", "-A");
    g(dir, "commit", "-qm", "c1");
    yield* writeText(path.join(dir, "src/auth.ts"), AUTH_A2);
    g(dir, "commit", "-qam", "c2");

    const c2 = yield* recheckSeal({ ledger, owner: lead, prior: c1 });

    assert.deepEqual(
      [c2.cache.fresh, c2.cache.cached, c2.cache.dropped],
      [["src/auth.ts"], ["src/db.ts", "src/ui.ts"], []]
    );
    assert.deepEqual(c2.files, ["src/auth.ts"]);
    assert.deepEqual(receipts(c2.seal), {
      "src/auth.ts": ["unread"],
      "src/db.ts": [c1.id],
      "src/ui.ts": [c1.id],
    });
    assert.deepEqual(c2.reopened, ["F1"], "only the finding on auth.ts moves");
    assert.deepEqual(
      [c2.seal.delta?.parent, c2.seal.delta?.root, c2.seal.delta?.depth],
      [c1.id, c1.id, 1]
    );

    // Invariant: an edit made while c2 is under review never changes what c2 reads.
    yield* writeText(path.join(dir, "src/ui.ts"), UI_C2);

    assert.deepEqual(yield* readable(c2.seal, "src/ui.ts"), {
      content: UI_C1,
      live: false,
    });
    assert.ok(
      yield* checkQuote(c2.seal, at("src/auth.ts", 1), AUTH_A2.trim()),
      "F1 can be decided on c2's own auth.ts"
    );

    const reportedC2 = readAndReported(c2.seal, ["src/auth.ts"]);

    const c3 = yield* recheckSeal({
      ledger: c2.ledger,
      owner: lead,
      prior: reportedC2,
    });

    assert.deepEqual(
      [c3.cache.fresh, c3.cache.cached],
      [["src/ui.ts"], ["src/auth.ts", "src/db.ts"]]
    );
    assert.deepEqual(receipts(c3.seal), {
      "src/auth.ts": [c2.seal.id],
      "src/db.ts": [c1.id],
      "src/ui.ts": ["unread"],
    });
    assert.deepEqual(
      coverageSummary(c3.seal).unread.map((r) => r.file),
      ["src/ui.ts"]
    );
    assert.deepEqual(
      [c3.seal.delta?.parent, c3.seal.delta?.root, c3.seal.delta?.depth],
      [c2.seal.id, c1.id, 2]
    );

    const stored = yield* (yield* Records).lineage(c3.seal.id);

    assert.deepEqual(
      stored.map((node) => node.id),
      [c3.seal.id, c2.seal.id, c1.id]
    );
    assert.deepEqual(
      stored[1]?.files["src/ui.ts"],
      c1.delta?.files["src/ui.ts"]
    );
  })
);

test(
  "a lineage walk stops at a seal recorded before lineage nodes existed",
  scopedReviewTest(function* legacyLineage() {
    const dir = yield* scratchRepo({ "src/a.ts": "a\n" });
    yield* writeTree(dir, { "src/a.ts": "b\n" });
    const sealed = yield* captureLocal(dir);
    const records = yield* Records;

    assert.deepEqual(
      (yield* records.lineage(sealed.id)).map((node) => node.id),
      [sealed.id]
    );

    const { delta, ...legacy } = sealed;
    assert.ok(delta);

    const c2 = yield* recheckSeal({
      ledger: Ledger.make({ entries: [], notes: [] }),
      owner: lead,
      prior: Seal.make({ ...legacy, reportedAt: T0 }),
    });

    assert.deepEqual(c2.cache.cached, ["src/a.ts"]);
    assert.deepEqual(
      [c2.seal.delta?.parent, c2.seal.delta?.root, c2.seal.delta?.depth],
      [sealed.id, sealed.id, 1]
    );
  })
);
