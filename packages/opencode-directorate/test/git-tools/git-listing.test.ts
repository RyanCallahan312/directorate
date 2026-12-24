import { test } from "bun:test";
import assert from "node:assert/strict";

import {
  Data,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Result,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";
import type { ExitStatus } from "effect/process/ChildProcessSpawner";
import {
  ChildProcessSpawner,
  ExitCode,
  makeHandle,
} from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";

import { GitHistory, gitLayer, GitListing } from "../../src/platform/git.ts";
import { Worktree } from "../../src/platform/git/worktree.ts";
import { nodeLayer } from "../../src/platform/platform.ts";
import { writeText, writeTree } from "../effect-test.ts";
import { fixtureGit } from "../git-fixture.ts";
import { scopedReviewTest, scratchRepo } from "../review-support.ts";

const g = (dir: string, ...args: string[]) => fixtureGit(dir, args);

test(
  "hidden listing compares both live and indexed entries and does not turn sparse absence into deletion",
  scopedReviewTest(function* hiddenEntries() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const dir = yield* scratchRepo({
      "live.txt": "base",
      "mode.txt": "base",
      "object.txt": "base",
      "sparse.txt": "base",
      "steady.txt": "base",
    });

    g(dir, "update-index", "--chmod=+x", "mode.txt");
    yield* writeText(path.join(dir, "object.txt"), "staged");
    g(dir, "add", "object.txt");
    yield* writeText(path.join(dir, "object.txt"), "base");
    g(
      dir,
      "update-index",
      "--assume-unchanged",
      "live.txt",
      "mode.txt",
      "object.txt",
      "steady.txt"
    );
    yield* writeText(path.join(dir, "live.txt"), "unstaged");
    g(dir, "update-index", "--skip-worktree", "sparse.txt");
    g(dir, "update-index", "--assume-unchanged", "sparse.txt");
    yield* fs.remove(path.join(dir, "sparse.txt"));
    assert.match(g(dir, "ls-files", "-v", "sparse.txt"), /^s /u);

    const result = yield* GitListing.use((git) =>
      git.changes(dir, "HEAD")
    ).pipe(
      Effect.provide(Layer.fresh(gitLayer).pipe(Layer.provide(nodeLayer))),
      Effect.timeout("3 seconds")
    );

    assert.deepEqual(result.hidden.toSorted(), [
      "live.txt",
      "mode.txt",
      "object.txt",
    ]);
    assert.deepEqual(result.names, ["live.txt", "mode.txt", "object.txt"]);
    assert.deepEqual(result.gone, new Set());
  })
);

test(
  "combined listing retries with independent legacy caps only on stdout overflow",
  scopedReviewTest(function* listingOverflow() {
    const dir = yield* scratchRepo({ "[dir]/tracked": "base\n" });
    yield* writeTree(dir, {
      "[dir]/? new": "extra\n",
      outside: "not scoped\n",
    });

    // Share one chunk rather than allocating 256 MiB to exercise the production cap.
    const block = new Uint8Array(64 * 1024);

    const overCap = Stream.fromIterable(
      Array.from({ length: 4097 }, () => block)
    );

    const listingWithOverflow = Effect.fnUntraced(function* simulateOverflow(
      output: "stdout" | "stderr"
    ) {
      const native = yield* ChildProcessSpawner;
      const listings: string[] = [];

      const spawner = {
        ...native,
        spawn: (request: ChildProcess.Command) => {
          const child = native.spawn(request);

          if (
            !ChildProcess.isStandardCommand(request) ||
            !request.args.includes("ls-files")
          ) {
            return child;
          }

          if (!request.args.includes("--cached")) {
            listings.push(
              request.args.includes("--others") ? "others" : "index"
            );

            return child;
          }

          listings.push("combined");

          return child.pipe(
            Effect.map((handle) => makeHandle({ ...handle, [output]: overCap }))
          );
        },
      };

      const changes = yield* Effect.gen(function* changes() {
        const listing = yield* GitListing;
        const history = yield* GitHistory;

        return yield* listing.changes(dir, yield* history.head(dir), ["[dir]"]);
      }).pipe(
        Effect.provide(Layer.fresh(gitLayer)),
        Effect.provideService(ChildProcessSpawner, spawner),
        Effect.result
      );

      return { changes, listings };
    });

    const stdout = yield* listingWithOverflow("stdout");
    assert.deepEqual(Result.getOrThrow(stdout.changes), {
      gone: new Set(),
      hidden: [],
      names: ["[dir]/? new"],
    });
    assert.deepEqual(stdout.listings.toSorted(), [
      "combined",
      "index",
      "others",
    ]);

    const stderr = yield* listingWithOverflow("stderr");
    assert.deepEqual(stderr.listings, ["combined"]);
    assert.ok(Result.isFailure(stderr.changes));
    assert.equal(
      stderr.changes.failure.message,
      "git ls-files failed: stderr exceeded 268435456 bytes"
    );
  })
);

test(
  "split listing spends the remainder of the original deadline",
  scopedReviewTest(function* splitListingDeadline() {
    const expired = yield* Effect.gen(function* listingDeadline() {
      const native = yield* ChildProcessSpawner;

      const handle = yield* native.spawn(
        ChildProcess.make(process.execPath, ["-e", ""])
      );

      const started = yield* Deferred.make<true>();
      const splitting = yield* Deferred.make<true>();
      const block = new Uint8Array(64 * 1024);

      const overflow = Deferred.succeed(started, true).pipe(
        Effect.andThen(Effect.sleep("119 seconds")),
        Effect.as(block),
        Stream.fromEffect,
        Stream.concat(
          Stream.fromIterable(Array.from({ length: 4096 }, () => block))
        )
      );

      const spawner = {
        ...native,
        spawn: (request: ChildProcess.Command) => {
          const args = ChildProcess.isStandardCommand(request)
            ? request.args
            : [];

          const listing = args.includes("ls-files");

          if (listing && !args.includes("--cached")) {
            return Deferred.succeed(splitting, true).pipe(
              Effect.andThen(Effect.never)
            );
          }

          return Effect.succeed(
            makeHandle({
              ...handle,
              exitCode: Effect.succeed(ExitCode(0)),
              exitStatus: Effect.succeed(
                Data.taggedEnum<ExitStatus>().Exited({ code: ExitCode(0) })
              ),
              stderr: Stream.empty,
              stdout: listing ? overflow : Stream.empty,
            })
          );
        },
      };

      const fiber = yield* GitListing.use((git) =>
        git.changes("/repo", "base", ["[literal]"])
      ).pipe(
        Effect.provide(Layer.fresh(gitLayer)),
        Effect.provideService(ChildProcessSpawner, spawner),
        Effect.flip,
        Effect.forkChild
      );

      yield* Deferred.await(started);
      yield* TestClock.adjust("119 seconds");
      yield* Deferred.await(splitting);
      yield* TestClock.adjust("1 second");

      const exit = fiber.pollUnsafe();

      assert.ok(exit, "the original deadline must end the split listing");

      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped);

    assert.equal(expired.message, "git ls-files failed: timed out after 120s");
  })
);

test(
  "working tree does not follow parent symlinks or treat a non-directory parent as a path",
  scopedReviewTest(function* parentEntries() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const dir = yield* scratchRepo({
      "actual/file": "bytes",
      parent: "not a directory",
    });

    yield* fs.symlink("actual", path.join(dir, "linked"));

    yield* Worktree.use((tree) =>
      Effect.gen(function* parentPaths() {
        for (const file of ["linked/file", "parent/file"]) {
          assert.equal(yield* tree.present(dir, file), false);
          assert.equal((yield* tree.entry(dir, file)).mode, "absent");
        }

        assert.equal(yield* tree.present(dir, "actual/file"), true);
        assert.equal((yield* tree.entry(dir, "linked")).mode, "link");
      })
    );
  })
);

test(
  "a trailing slash is not a checked-out gitlink",
  scopedReviewTest(function* gitlinkTrailingSlash() {
    const dir = yield* scratchRepo();
    const nested = yield* scratchRepo({ file: "bytes" });
    g(dir, "clone", "-q", nested, "nested");
    const head = g(nested, "rev-parse", "HEAD").trim();

    yield* Worktree.use((tree) =>
      Effect.gen(function* nestedEntries() {
        const bare = yield* tree.entry(dir, "nested");
        const trailing = yield* tree.entry(dir, "nested/");

        assert.equal(bare.gitMode, "160000");
        assert.equal(
          new TextDecoder().decode(bare.buf),
          `Subproject commit ${head}\n`
        );
        assert.equal(trailing.mode, "absent");
        assert.equal(trailing.buf, undefined);
      })
    );
  })
);

test(
  "any of the three execute bits sets Git's executable mode; write bits alone do not",
  scopedReviewTest(function* executableBits() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* scratchRepo();

    for (const mode of [0o644, 0o744, 0o654, 0o645]) {
      const octal = mode.toString(8);
      const file = path.join(dir, octal);
      yield* writeText(file, "bytes");
      yield* fs.chmod(file, mode);

      const entry = yield* Worktree.use((tree) => tree.entry(dir, octal));

      assert.equal(
        entry.gitMode,
        mode === 0o644 ? "100644" : "100755",
        `mode ${octal}`
      );
    }
  })
);

test(
  "text checkouts take executable and symlink modes from the Git index on Windows",
  scopedReviewTest(function* windowsIndexModes() {
    const dir = yield* scratchRepo();
    const paths = yield* Path.Path;
    yield* writeTree(dir, { run: "bytes", link: "target" });
    g(dir, "add", "run", "link");
    g(dir, "update-index", "--chmod=+x", "run");
    const oid = g(dir, "hash-object", "link").trim();
    g(dir, "update-index", "--cacheinfo", `120000,${oid},link`);

    const [file, link] = yield* Worktree.use((tree) =>
      Effect.all([tree.entry(dir, "run"), tree.entry(dir, "link")], {
        concurrency: 1,
      })
    ).pipe(
      Effect.provide(Layer.fresh(Worktree.layer)),
      Effect.provideService(Path.Path, { ...paths, sep: "\\" })
    );

    assert.equal(file.gitMode, "100755");
    assert.equal(link.gitMode, "120000");
    assert.deepEqual(link.buf, new TextEncoder().encode("symlink -> target\n"));
    assert.deepEqual(link.linkTarget, new TextEncoder().encode("target"));
  })
);

test(
  "gone paths outrank withheld presence, and ordinary signatures retain entry, mode and bytes",
  scopedReviewTest(function* worktreeSignatures() {
    const dir = yield* scratchRepo();
    yield* writeTree(dir, { ".env": "secret", plain: "abc" });

    yield* Worktree.use((tree) =>
      Effect.gen(function* signatures() {
        const gone = new Set([".env", "plain"]);
        const retained = new Set<string>();
        assert.deepEqual(yield* tree.signature(dir, ".env", gone), {
          sig: "deleted",
        });
        assert.deepEqual(yield* tree.signature(dir, "plain", gone), {
          sig: "deleted",
        });
        assert.deepEqual(yield* tree.signature(dir, ".env", retained), {
          sig: "withheld",
        });

        const missing = yield* tree.signature(dir, "missing", retained);
        assert.equal(missing.sig, "deleted");
        assert.equal(missing.entry?.buf, undefined);

        const signed = yield* tree.signature(dir, "plain", retained);
        assert.equal(
          signed.sig,
          "file:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert.equal(new TextDecoder().decode(signed.entry?.buf), "abc");
      })
    );
  })
);

test(
  "worktree fingerprint includes the base and all signatures in sorted path order",
  scopedReviewTest(function* sortedFingerprint() {
    const tree = yield* Worktree;
    const ordered = { a: "file:a", b: "deleted" };

    const reversed = Object.fromEntries(Object.entries(ordered).toReversed());

    const first = yield* tree.fingerprintOf("base", ordered);
    assert.equal(yield* tree.fingerprintOf("base", reversed), first);
    assert.notEqual(yield* tree.fingerprintOf("new-base", ordered), first);
    assert.notEqual(
      yield* tree.fingerprintOf("base", { ...ordered, b: "withheld" }),
      first
    );
  })
);
