import { test } from "bun:test";
import assert from "node:assert/strict";

import {
  DateTime,
  Effect,
  FileSystem,
  Path,
  Ref,
  Result,
  Schema,
} from "effect";

import { Ledger } from "../../src/ledger/entry.ts";
import { UnreadableFile } from "../../src/platform/git/command.ts";
import { CaptureDrift, retryCaptureOnDrift } from "../../src/seal/capture.ts";
import {
  checkQuote,
  fromSecrets,
  isWithheld,
  linesOf,
  NotInSeal,
  readable,
  Withheld,
} from "../../src/seal/content.ts";
import { coverageSummary } from "../../src/seal/coverage.ts";
import { assemble } from "../../src/seal/diff.ts";
import { checkEvidence } from "../../src/seal/evidence.ts";
import { InvalidRead } from "../../src/seal/history.ts";
import { AnchorRejected } from "../../src/seal/quote.ts";
import { RawDiff } from "../../src/seal/raw-diff.ts";
import { Seal } from "../../src/seal/record.ts";
import { Anchor, Region } from "../../src/seal/region.ts";
import { TargetMismatch } from "../../src/seal/target-parity.ts";
import { history, listFiles, readLines } from "../../src/seal/views.ts";
import { createSeal, recheckSeal } from "../capture-fixtures.ts";
import { scopedTest, writeText, writeTree } from "../effect-test.ts";
import { fixtureGit } from "../git-fixture.ts";
import { expectFailure } from "../machine-protocol.ts";
import {
  captureLocal,
  confirmedBy,
  entry,
  lead,
  refuter,
  scopedReviewTest,
  scratchRepo,
} from "../review-support.ts";

const g = (dir: string, ...a: string[]) => fixtureGit(dir, a);

const at = (path: string, line: number) =>
  Anchor.make({ endLine: line, line, path, side: "new" });

test("diff status: an excluded file's content change stays modified; binary stays binary; mode-only is mode", () => {
  const patch = [
    "diff --git a/package-lock.json b/package-lock.json",
    "index 1..2 100644",
    "--- a/package-lock.json",
    "+++ b/package-lock.json",
    "@@ -1 +1 @@",
    "-{}",
    '+{"a":1}',
    "diff --git a/img.png b/img.png",
    "index 3..4 100644",
    "Binary files a/img.png and b/img.png differ",
    "diff --git a/run.sh b/run.sh",
    "old mode 100644",
    "new mode 100755",
    "",
  ].join("\n");

  const pieces = Schema.decodeSync(RawDiff)(
    [
      ":100644 100644 1 2 M",
      "package-lock.json",
      ":100644 100644 3 4 M",
      "img.png",
      ":100644 100755 5 5 M",
      "run.sh",
      "",
      patch,
    ].join("\0")
  );

  const { files } = assemble(pieces);

  assert.deepEqual(
    files.map((f) => [f.path, f.status, Boolean(f.excluded)]),
    [
      ["package-lock.json", "modified", true],
      ["img.png", "binary", true],
      ["run.sh", "mode", false],
    ]
  );
});

test("lines: a final newline ends the last line rather than starting another", () => {
  assert.deepEqual(linesOf("a\nb\n"), ["a", "b"]);
  assert.deepEqual(linesOf("a\nb"), ["a", "b"]);
  assert.deepEqual(linesOf("a\n\n"), ["a", ""]);
  assert.equal(linesOf("").length, 1);
});

test(
  "reads, anchors, and evidence count a newline-terminated file's lines exactly",
  scopedReviewTest(function* countSealedLines() {
    const path = yield* Path.Path;
    const dir = yield* scratchRepo({ "src/a.ts": "const first = 1\n" });
    yield* writeText(
      path.join(dir, "src/a.ts"),
      "const first = 1\nconst second = 2\n"
    );
    const seal = yield* captureLocal(dir);

    assert.match(
      yield* readLines(seal, "src/a.ts", "new"),
      /^src\/a\.ts:1-2 of 2 · /u
    );

    assert.ok(yield* checkQuote(seal, at("src/a.ts", 2), "const second = 2"));

    const quote = expectFailure(
      yield* Effect.exit(
        checkQuote(seal, at("src/a.ts", 3), "const second = 2")
      ),
      Schema.is(AnchorRejected)
    );

    assert.match(
      quote.message,
      /src\/a\.ts:3 is outside the file \(2 lines\)/u
    );

    assert.deepEqual(yield* checkEvidence(seal, ["src/a.ts:2"]), [
      "src/a.ts:2",
    ]);

    const evidence = expectFailure(
      yield* Effect.exit(checkEvidence(seal, ["src/a.ts:3"])),
      Schema.is(
        Schema.TaggedStruct("EvidenceRejected", {
          message: Schema.String,
        })
      )
    );

    assert.match(
      evidence.message,
      /src\/a\.ts:3: line outside file \(2 lines\)/u
    );
  })
);

test(
  "capture retries: the final failure carries the last attempt's reason",
  scopedTest(function* lastDriftFailure() {
    const attempts = yield* Ref.make(0);

    const drifting = Ref.updateAndGet(attempts, (n) => n + 1).pipe(
      Effect.flatMap((n) =>
        Effect.fail(new CaptureDrift({ reason: `attempt ${n} moved` }))
      ),
      retryCaptureOnDrift("Files kept changing while sealing.")
    );

    const failure = expectFailure(
      yield* Effect.exit(drifting),
      Schema.is(
        Schema.TaggedStruct("CaptureFailed", {
          message: Schema.String,
        })
      )
    );

    assert.match(
      failure.message,
      /^.*Files kept changing while sealing\. Last attempt: attempt 3 moved\.$/u
    );
    assert.equal(yield* Ref.get(attempts), 3);
  })
);

test(
  "capture retries stop on the first non-drift failure and preserve that exact error",
  scopedTest(function* stopOnNonDrift() {
    const attempts = yield* Ref.make(0);
    const stopped = new Error("git could not read the commit");

    const capturing = Effect.gen(function* capturing() {
      const attempt = yield* Ref.updateAndGet(attempts, (n) => n + 1);

      if (attempt === 1) {
        return yield* new CaptureDrift({ reason: "worktree moved" });
      }

      return yield* Effect.fail(stopped);
    }).pipe(
      retryCaptureOnDrift("Files kept changing while sealing."),
      Effect.result
    );

    const result = yield* capturing;

    assert.ok(Result.isFailure(result));
    assert.strictEqual(result.failure, stopped);
    assert.equal(yield* Ref.get(attempts), 2);
  })
);

const reportedAfterReading = (seal: Seal) =>
  Seal.make({
    ...seal,
    regions: seal.regions.map((r) =>
      Region.make({ ...r, ownerRead: true, readBy: ["owner"] })
    ),
    reportedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  });

test(
  "a literal-SHA re-check after a fix commit fails closed instead of carrying reads silently; an explicit target advances it with honest receipts",
  scopedReviewTest(function* literalShaRecheck() {
    const path = yield* Path.Path;

    const dir = yield* scratchRepo({
      "src/a.ts": "export const a = 1\n",
      "src/b.ts": "export const b = 1\n",
    });

    yield* writeTree(dir, {
      "src/a.ts": "export const a = 2\n",
      "src/b.ts": "export const b = 2\n",
    });
    g(dir, "commit", "-qam", "change");

    const sealed = yield* createSeal({
      mode: "standard",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    });

    const prior = reportedAfterReading(sealed);

    const ledger = Ledger.make({
      entries: [
        entry("F1", {
          anchor: at("src/a.ts", 1),
          evidence: ["src/a.ts:1"],
          quote: "export const a = 2",
          severity: "important",
          status: "confirmed",
          verdicts: [confirmedBy(refuter, ["src/a.ts:1"])],
        }),
      ],
      notes: [],
    });

    yield* writeText(path.join(dir, "src/a.ts"), "export const a = 3\n");
    g(dir, "commit", "-qam", "fix");
    const fix = g(dir, "rev-parse", "HEAD").trim();

    const refused = expectFailure(
      yield* Effect.exit(recheckSeal({ ledger, owner: lead, prior })),
      Schema.is(TargetMismatch)
    );

    assert.match(
      refused.message,
      new RegExp(
        `pins commit ${prior.headSha.slice(0, 10)}, but HEAD is now ${fix.slice(0, 10)}`,
        "u"
      )
    );

    const crossed = expectFailure(
      yield* Effect.exit(
        recheckSeal({ ledger, owner: lead, prior, target: { kind: "local" } })
      ),
      Schema.is(TargetMismatch)
    );

    assert.match(
      crossed.message,
      /sealed a commit; this target seals the working tree/u
    );

    const advanced = yield* recheckSeal({
      ledger,
      owner: lead,
      prior,
      target: { base: prior.baseSha, head: "HEAD", kind: "range" },
    });

    assert.ok(advanced.advanced);
    assert.equal(advanced.seal.headSha, fix);
    assert.equal(advanced.seal.baseSha, prior.baseSha);
    assert.deepEqual(advanced.files, ["src/a.ts"]);
    assert.deepEqual(advanced.reopened, ["F1"]);

    const cov = coverageSummary(advanced.seal);

    const byFile = (f: string) =>
      advanced.seal.regions.filter((region) => region.file === f);

    assert.ok(byFile("src/a.ts").every((region) => region.awaitsOwnerReview));
    assert.deepEqual(
      cov.inherited.map((region) => [region.file, region.inherited]),
      byFile("src/b.ts").map((region) => [region.file, prior.id])
    );
    assert.equal(cov.fresh, 0);
    assert.equal(cov.read, cov.inherited.length);
    assert.deepEqual(
      cov.unread.map((region) => region.file),
      byFile("src/a.ts").map((region) => region.file)
    );
  })
);

/** A permission failure, told as an unreadable file: not "not found", and not relabelled as a rejected anchor or evidence. */
const assertPermissionDenied = (error: UnreadableFile) => {
  assert.equal(error.path, "node_modules/lib/index.js");
  assert.match(
    error.message,
    /^Cannot read node_modules\/lib\/index\.js: .*PermissionDenied/u
  );
  assert.doesNotMatch(
    error.message,
    /not found|Rejected evidence|Use side:"old"/u
  );
};

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an installed dependency that cannot be read fails as unreadable, not as missing or rejected",
  scopedReviewTest(function* unreadableDependency() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const dir = yield* scratchRepo({
      ".gitignore": "node_modules/\n",
      "src/a.ts": "a\n",
    });

    yield* writeTree(dir, {
      "src/a.ts": "b\n",
      "node_modules/lib/index.js": "module.exports = 1\n",
    });
    const file = path.join(dir, "node_modules/lib/index.js");
    const seal = yield* captureLocal(dir);
    yield* Effect.acquireRelease(fs.chmod(file, 0o000), () =>
      fs.chmod(file, 0o644).pipe(Effect.orDie)
    );

    assertPermissionDenied(
      expectFailure(
        yield* Effect.exit(readable(seal, "node_modules/lib/index.js")),
        Schema.is(UnreadableFile)
      )
    );
    assertPermissionDenied(
      expectFailure(
        yield* Effect.exit(
          checkEvidence(seal, ["node_modules/lib/index.js:1"])
        ),
        Schema.is(UnreadableFile)
      )
    );
    assertPermissionDenied(
      expectFailure(
        yield* Effect.exit(
          checkQuote(
            seal,
            at("node_modules/lib/index.js", 1),
            "module.exports = 1"
          )
        ),
        Schema.is(UnreadableFile)
      )
    );

    // A dependency that is not there at all is still simply not found.
    const missing = expectFailure(
      yield* Effect.exit(readable(seal, "node_modules/lib/missing.js")),
      Schema.is(NotInSeal)
    );

    assert.match(missing.message, /not found/u);
  })
);

test(
  "an installed dependency path that fails to read for any reason but absence is unreadable; an absent one is not in the seal",
  scopedReviewTest(function* distinguishUnreadableFromAbsent() {
    const dir = yield* scratchRepo({
      ".gitignore": "node_modules/\n",
      "src/a.ts": "a\n",
    });

    yield* writeTree(dir, {
      "src/a.ts": "b\n",
      "node_modules/lib/index.js": "module.exports = 1\n",
    });
    const seal = yield* captureLocal(dir);

    const unreadable = expectFailure(
      yield* Effect.exit(readable(seal, "node_modules/lib")),
      Schema.is(UnreadableFile)
    );

    assert.match(unreadable.message, /^Cannot read node_modules\/lib: /u);
    assert.doesNotMatch(unreadable.message, /not found/u);

    const missing = expectFailure(
      yield* Effect.exit(readable(seal, "node_modules/lib/missing.js")),
      Schema.is(NotInSeal)
    );

    assert.match(missing.message, /not found/u);
  })
);

test(
  "history: git refusing a blame is a rejected read in git's words, not empty output",
  scopedReviewTest(function* gitBlameFailure() {
    const path = yield* Path.Path;
    const dir = yield* scratchRepo({ "src/a.ts": "a\n" });
    yield* writeText(path.join(dir, "src/a.ts"), "b\n");
    g(dir, "commit", "-qam", "second commit");

    const seal = yield* createSeal({
      mode: "standard",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    });

    const outside = expectFailure(
      yield* Effect.exit(
        history(seal, { kind: "blame", path: "src/a.ts", start: 5 })
      ),
      Schema.is(InvalidRead)
    );

    assert.match(outside.message, /git blame failed/u);
    assert.match(outside.message, /has only 1 line/u);

    const missing = expectFailure(
      yield* Effect.exit(history(seal, { kind: "blame", path: "src/nope.ts" })),
      Schema.is(InvalidRead)
    );

    assert.match(missing.message, /git blame failed/u);
    assert.match(
      yield* history(seal, { kind: "log", path: "src/a.ts" }),
      /second commit/u
    );
  })
);

test(
  "an installed dependency read from disk is withheld when binary or over 4 MiB",
  scopedReviewTest(function* binaryAndOversizedDependencies() {
    const dir = yield* scratchRepo({
      ".gitignore": "node_modules/\n",
      "src/a.ts": "a\n",
    });

    yield* writeTree(dir, {
      "src/a.ts": "b\n",
      "node_modules/lib/addon.node": new Uint8Array([
        0x7f, 0x45, 0x4c, 0x46, 0, 1,
      ]),
      "node_modules/lib/big.js": "x".repeat(4 * 1024 * 1024 + 1),
      "node_modules/lib/index.js": "module.exports = 1\n",
    });
    const seal = yield* captureLocal(dir);

    const binary = expectFailure(
      yield* Effect.exit(readable(seal, "node_modules/lib/addon.node")),
      Schema.is(Withheld)
    );

    assert.match(binary.message, /binary file/u);

    const big = expectFailure(
      yield* Effect.exit(readable(seal, "node_modules/lib/big.js")),
      Schema.is(Withheld)
    );

    assert.match(big.message, /is 4194305 bytes.*over 4 MiB/u);
    assert.deepEqual(yield* readable(seal, "node_modules/lib/index.js"), {
      content: "module.exports = 1\n",
      live: true,
    });
  })
);

test(
  "a file renamed from a secret-like path is withheld on the sealed side only, from one lookup",
  scopedReviewTest(function* secretRename() {
    const dir = yield* scratchRepo({ ".env": "TOKEN=1\n", "src/a.ts": "a\n" });
    g(dir, "mv", ".env", "config.txt");
    const seal = yield* captureLocal(dir);
    const copied = fromSecrets(seal);

    assert.deepEqual([...copied], ["config.txt"]);
    assert.ok(isWithheld(seal, "config.txt"));
    assert.ok(isWithheld(seal, "config.txt", "new", copied));
    assert.ok(!isWithheld(seal, "config.txt", "old", copied));
    assert.ok(isWithheld(seal, ".env", "old", copied));
    assert.ok(!isWithheld(seal, "src/a.ts", "new", copied));
    assert.match(yield* listFiles(seal), /^config\.txt {2}\(withheld\)$/mu);
  })
);
