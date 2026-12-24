import { describe, test } from "bun:test";
import assert from "node:assert/strict";

import { Struct, DateTime, Path } from "effect";

import { Ledger } from "../../src/ledger/entry.ts";
import { RecordCommit, Records } from "../../src/records/records.ts";
import { carriedEntries } from "../../src/review/lifecycle/carry.ts";
import { checkQuote, readable } from "../../src/seal/content.ts";
import { markShown, Shown } from "../../src/seal/coverage.ts";
import { FileDelta } from "../../src/seal/graph.ts";
import { Seal } from "../../src/seal/record.ts";
import { Changes, FileEntry } from "../../src/seal/region.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { recheckSeal } from "../capture-fixtures.ts";
import { writeText, writeTree } from "../effect-test.ts";
import { bareSeal } from "../fixtures.ts";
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
  Seal.make(
    Struct.assign(
      markShown(
        seal,
        seal.regions
          .filter((r) => files === undefined || files.includes(r.file))
          .map((r) => Shown.make({ complete: true, id: r.id, next: 0 })),
        leadOf(seal)
      ),
      { reportedAt: T0 }
    )
  );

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
    assert.notEqual(
      yield* checkQuote(c2.seal, at("src/auth.ts", 1), AUTH_A2.trim()),
      undefined,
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
  "a re-check of a stored review recorded before lineage nodes hashes that parent from its record, and the stored walk stops there",
  scopedReviewTest(function* legacyLineage() {
    const dir = yield* scratchRepo({ "src/a.ts": "a\n" });
    yield* writeTree(dir, { "src/a.ts": "b\n" });
    const { delta, ...legacy } = yield* captureLocal(dir);
    const parent = Seal.make({ ...legacy, reportedAt: T0 });

    assert.ok(delta);
    yield* RecordCommit.use((records) =>
      records.commit(parent.id, { out: undefined, seal: parent })
    );

    const c2 = yield* recheckSeal({
      ledger: Ledger.make({ entries: [], notes: [] }),
      owner: lead,
      prior: parent,
    });

    assert.deepEqual(c2.cache.cached, ["src/a.ts"]);
    assert.deepEqual(
      (yield* (yield* Records).lineage(c2.seal.id)).map((node) => ({
        depth: node.depth,
        id: node.id,
        parent: node.parent,
        root: node.root,
      })),
      [{ depth: 1, id: c2.seal.id, parent: parent.id, root: parent.id }]
    );
  })
);

const PRIOR_ID = SealIdSchema.make("directorate-20260101000000-0a0a0a");

const modified = (path: string) =>
  FileEntry.make({ added: 1, path, removed: 1, status: "modified" });

const prior = bareSeal({
  files: ["src/auth.ts", "src/db.ts", "src/gone.ts"].map(modified),
  id: PRIOR_ID,
  reportedAt: T0,
});

const evidence = ({
  cache = {},
  changed = [],
  baseMoved = false,
  liveDependencies = [],
}: {
  readonly baseMoved?: boolean;
  readonly cache?: Partial<FileDelta>;
  readonly changed?: readonly string[];
  readonly liveDependencies?: readonly string[];
}) => ({
  cache: FileDelta.make({
    cached: [],
    callerStale: [],
    dropped: [],
    fresh: [],
    signatureMoved: [],
    ...cache,
  }),
  captured: bareSeal({ files: ["src/auth.ts", "src/db.ts"].map(modified) }),
  changes: Changes.make({ baseMoved, files: [...changed] }),
  liveDependencies,
});

const confirmedOn = (
  path: string,
  side: "new" | "old" = "new",
  more: readonly string[] = []
) =>
  entry("F1", {
    anchor: at(path, 1, side),
    evidence: [`${path}:1`, ...more],
    severity: "important",
    status: "confirmed",
    verdicts: [confirmedBy(refuter, [`${path}:1`])],
  });

const outcome = (
  e: ReturnType<typeof entry>,
  ev: ReturnType<typeof evidence>
) =>
  carriedEntries(prior, Ledger.make({ entries: [e], notes: [] }), ev).map(
    (c) => ({
      carriedFrom: c.entry.carried?.id,
      id: c.entry.id,
      kept: c.kept,
      reason: c.entry.staleReason,
    })
  );

const RESTS = "decide whether it is still present (re-anchor) or resolved";

describe("carriedEntries", () => {
  test("a confirmed finding on a caller whose callee changed only in its body", () => {
    assert.deepEqual(
      outcome(
        confirmedOn("src/db.ts"),
        evidence({ cache: { cached: ["src/db.ts"], fresh: ["src/auth.ts"] } })
      ),
      [{ carriedFrom: "F1", id: "F1", kept: true, reason: undefined }]
    );
  });

  test("an open entry", () => {
    assert.deepEqual(outcome(entry("F1"), evidence({})), [
      {
        carriedFrom: "F1",
        id: "F1",
        kept: false,
        reason: `unverified in ${PRIOR_ID}; decide it on the current code`,
      },
    ]);
  });

  test("an entry whose file left the change, even though that file changed too", () => {
    assert.deepEqual(
      outcome(
        confirmedOn("src/gone.ts"),
        evidence({ changed: ["src/gone.ts"] })
      ),
      [
        {
          carriedFrom: "F1",
          id: "F1",
          kept: false,
          reason: `src/gone.ts is no longer part of the change since ${PRIOR_ID}; decide whether it is resolved`,
        },
      ]
    );
  });

  test("an entry on a file that changed, even though it is also caller-stale", () => {
    assert.deepEqual(
      outcome(
        confirmedOn("src/db.ts"),
        evidence({
          cache: {
            callerStale: ["src/db.ts"],
            signatureMoved: ["src/auth.ts"],
          },
          changed: ["src/db.ts"],
        })
      ),
      [
        {
          carriedFrom: "F1",
          id: "F1",
          kept: false,
          reason: `code it rests on changed since ${PRIOR_ID} (src/db.ts); ${RESTS}`,
        },
      ]
    );
  });

  test("an entry on removed code after the base moved", () => {
    assert.deepEqual(
      outcome(confirmedOn("src/db.ts", "old"), evidence({ baseMoved: true })),
      [
        {
          carriedFrom: "F1",
          id: "F1",
          kept: false,
          reason: `code it rests on changed since ${PRIOR_ID} (base moved); ${RESTS}`,
        },
      ]
    );
  });

  test("an entry on a caller-stale file", () => {
    assert.deepEqual(
      outcome(
        confirmedOn("src/db.ts"),
        evidence({
          cache: {
            callerStale: ["src/db.ts"],
            signatureMoved: ["src/auth.ts"],
          },
        })
      ),
      [
        {
          carriedFrom: "F1",
          id: "F1",
          kept: false,
          reason: `it rests on src/db.ts, which imports code whose exported signature changed since ${PRIOR_ID} (src/auth.ts); ${RESTS}`,
        },
      ]
    );
  });

  test("an entry resting on an installed dependency read live", () => {
    assert.deepEqual(
      outcome(
        confirmedOn("src/db.ts", "new", ["node_modules/lib/index.js:3"]),
        evidence({ liveDependencies: ["node_modules/lib/index.js"] })
      ),
      [
        {
          carriedFrom: "F1",
          id: "F1",
          kept: false,
          reason: `it rests on installed dependencies read from disk (node_modules/lib/index.js), which may have changed since ${PRIOR_ID}; ${RESTS}`,
        },
      ]
    );
  });
});
