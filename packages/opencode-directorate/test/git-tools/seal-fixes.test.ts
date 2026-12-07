import { test } from "bun:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";

import { Effect, Ref, Result, Schema } from "effect";

import { Actor } from "../../src/agents/agent.ts";
import { UnreadableFile } from "../../src/platform/git/command.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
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
import { assemble } from "../../src/seal/diff.ts";
import { checkEvidence } from "../../src/seal/evidence.ts";
import { InvalidRead } from "../../src/seal/history.ts";
import { AnchorRejected } from "../../src/seal/quote.ts";
import { RawDiff } from "../../src/seal/raw-diff.ts";
import { Anchor } from "../../src/seal/region.ts";
import { history, listFiles, readLines } from "../../src/seal/views.ts";
import { createSeal } from "../capture-fixtures.ts";
import { fixtureGit, initFixtureRepo } from "../git-fixture.ts";
import { runPromise } from "../logs.ts";
import { expectFailure } from "../machine-protocol.ts";
import { join, run } from "../review-support.ts";
import { makeTestDir } from "../scratch.ts";

const g = (dir: string, ...a: string[]) => fixtureGit(dir, a);

const write = (dir: string, p: string, c: string) => {
  mkdirSync(join(dir, p, ".."), { recursive: true });
  writeFileSync(join(dir, p), c);
};

const repo = (files: Record<string, string>) => {
  const dir = makeTestDir("directorate-repo-");
  initFixtureRepo(dir);

  for (const [p, c] of Object.entries(files)) {
    write(dir, p, c);
  }

  g(dir, "add", ".");
  g(dir, "commit", "-qm", "init");

  return dir;
};

const lead = Actor.make({
  agent: "directorate_liaison",
  session: SessionIdSchema.make("ses_lead"),
});

const local = (dir: string) =>
  run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { kind: "local" },
    })
  );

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

test("reads, anchors, and evidence count a newline-terminated file's lines exactly", async () => {
  const dir = repo({ "src/a.ts": "const first = 1\n" });
  write(dir, "src/a.ts", "const first = 1\nconst second = 2\n");
  const seal = await local(dir);

  assert.match(
    await run(readLines(seal, "src/a.ts", "new")),
    /^src\/a\.ts:1-2 of 2 · /u
  );

  assert.ok(await run(checkQuote(seal, at("src/a.ts", 2), "const second = 2")));

  const quote = expectFailure(
    await run(
      Effect.exit(checkQuote(seal, at("src/a.ts", 3), "const second = 2"))
    ),
    Schema.is(AnchorRejected)
  );

  assert.match(quote.message, /src\/a\.ts:3 is outside the file \(2 lines\)/u);

  assert.deepEqual(await run(checkEvidence(seal, ["src/a.ts:2"])), [
    "src/a.ts:2",
  ]);

  const evidence = expectFailure(
    await run(Effect.exit(checkEvidence(seal, ["src/a.ts:3"]))),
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
});

test("capture retries: the final failure carries the last attempt's reason", async () => {
  const attempts = Ref.makeUnsafe(0);

  const drifting = Ref.updateAndGet(attempts, (n) => n + 1).pipe(
    Effect.flatMap((n) =>
      Effect.fail(new CaptureDrift({ reason: `attempt ${n} moved` }))
    ),
    retryCaptureOnDrift("Files kept changing while sealing.")
  );

  const failure = expectFailure(
    await runPromise(Effect.exit(drifting)),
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
  assert.equal(Ref.getUnsafe(attempts), 3);
});

test("capture retries stop on the first non-drift failure and preserve that exact error", async () => {
  const attempts = Ref.makeUnsafe(0);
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

  const result = await runPromise(capturing);

  assert.ok(Result.isFailure(result));
  assert.strictEqual(result.failure, stopped);
  assert.equal(Ref.getUnsafe(attempts), 2);
});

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
  async () => {
    const dir = repo({ ".gitignore": "node_modules/\n", "src/a.ts": "a\n" });
    write(dir, "src/a.ts", "b\n");
    write(dir, "node_modules/lib/index.js", "module.exports = 1\n");
    const file = join(dir, "node_modules/lib/index.js");
    const seal = await local(dir);
    chmodSync(file, 0o000);

    try {
      assertPermissionDenied(
        expectFailure(
          await run(Effect.exit(readable(seal, "node_modules/lib/index.js"))),
          Schema.is(UnreadableFile)
        )
      );
      assertPermissionDenied(
        expectFailure(
          await run(
            Effect.exit(checkEvidence(seal, ["node_modules/lib/index.js:1"]))
          ),
          Schema.is(UnreadableFile)
        )
      );
      assertPermissionDenied(
        expectFailure(
          await run(
            Effect.exit(
              checkQuote(
                seal,
                at("node_modules/lib/index.js", 1),
                "module.exports = 1"
              )
            )
          ),
          Schema.is(UnreadableFile)
        )
      );

      // A dependency that is not there at all is still simply not found.
      const missing = expectFailure(
        await run(Effect.exit(readable(seal, "node_modules/lib/missing.js"))),
        Schema.is(NotInSeal)
      );

      assert.match(missing.message, /not found/u);
    } finally {
      chmodSync(file, 0o644);
    }
  }
);

test("an installed dependency path that fails to read for any reason but absence is unreadable; an absent one is not in the seal", async () => {
  const dir = repo({ ".gitignore": "node_modules/\n", "src/a.ts": "a\n" });
  write(dir, "src/a.ts", "b\n");
  write(dir, "node_modules/lib/index.js", "module.exports = 1\n");
  const seal = await local(dir);

  const unreadable = expectFailure(
    await run(Effect.exit(readable(seal, "node_modules/lib"))),
    Schema.is(UnreadableFile)
  );

  assert.match(unreadable.message, /^Cannot read node_modules\/lib: /u);
  assert.doesNotMatch(unreadable.message, /not found/u);

  const missing = expectFailure(
    await run(Effect.exit(readable(seal, "node_modules/lib/missing.js"))),
    Schema.is(NotInSeal)
  );

  assert.match(missing.message, /not found/u);
});

test("history: git refusing a blame is a rejected read in git's words, not empty output", async () => {
  const dir = repo({ "src/a.ts": "a\n" });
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

  const outside = expectFailure(
    await run(
      Effect.exit(history(seal, { kind: "blame", path: "src/a.ts", start: 5 }))
    ),
    Schema.is(InvalidRead)
  );

  assert.match(outside.message, /git blame failed/u);
  assert.match(outside.message, /has only 1 line/u);

  const missing = expectFailure(
    await run(
      Effect.exit(history(seal, { kind: "blame", path: "src/nope.ts" }))
    ),
    Schema.is(InvalidRead)
  );

  assert.match(missing.message, /git blame failed/u);
  assert.match(
    await run(history(seal, { kind: "log", path: "src/a.ts" })),
    /second commit/u
  );
});

test("an installed dependency read from disk is withheld when binary or over 4 MiB", async () => {
  const dir = repo({ ".gitignore": "node_modules/\n", "src/a.ts": "a\n" });
  write(dir, "src/a.ts", "b\n");
  mkdirSync(join(dir, "node_modules/lib"), { recursive: true });
  writeFileSync(
    join(dir, "node_modules/lib/addon.node"),
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1])
  );
  writeFileSync(
    join(dir, "node_modules/lib/big.js"),
    "x".repeat(4 * 1024 * 1024 + 1)
  );
  write(dir, "node_modules/lib/index.js", "module.exports = 1\n");
  const seal = await local(dir);

  const binary = expectFailure(
    await run(Effect.exit(readable(seal, "node_modules/lib/addon.node"))),
    Schema.is(Withheld)
  );

  assert.match(binary.message, /binary file/u);

  const big = expectFailure(
    await run(Effect.exit(readable(seal, "node_modules/lib/big.js"))),
    Schema.is(Withheld)
  );

  assert.match(big.message, /is 4194305 bytes.*over 4 MiB/u);
  assert.deepEqual(await run(readable(seal, "node_modules/lib/index.js")), {
    content: "module.exports = 1\n",
    live: true,
  });
});

test("a file renamed from a secret-like path is withheld on the sealed side only, from one lookup", async () => {
  const dir = repo({ ".env": "TOKEN=1\n", "src/a.ts": "a\n" });
  g(dir, "mv", ".env", "config.txt");
  const seal = await local(dir);
  const copied = fromSecrets(seal);

  assert.deepEqual([...copied], ["config.txt"]);
  assert.ok(isWithheld(seal, "config.txt"));
  assert.ok(isWithheld(seal, "config.txt", "new", copied));
  assert.ok(!isWithheld(seal, "config.txt", "old", copied));
  assert.ok(isWithheld(seal, ".env", "old", copied));
  assert.ok(!isWithheld(seal, "src/a.ts", "new", copied));
  assert.match(await run(listFiles(seal)), /^config\.txt {2}\(withheld\)$/mu);
});
