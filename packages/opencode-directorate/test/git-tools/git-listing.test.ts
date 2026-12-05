import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { chmodSync, symlinkSync, unlinkSync } from "node:fs";

import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  Path,
  Predicate,
  Redacted,
  Result,
  Sink,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";
import {
  ChildProcessSpawner,
  ExitCode,
  makeHandle,
  make as makeSpawner,
  ProcessId,
} from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";

import { GitHistory, gitLayer, GitListing } from "../../src/platform/git.ts";
import { Worktree } from "../../src/platform/git/worktree.ts";
import { verifyLogs } from "../logs.ts";
import { g, repo, run, write } from "../review-support.ts";

afterEach(verifyLogs);

// The hidden-index fixture needs real Git output, but does not exercise pipe
// streaming. Run its small commands to completion without async pipe readers.
const hiddenListingSpawner = makeSpawner((command) =>
  Effect.sync(() => {
    assert.ok(ChildProcess.isStandardCommand(command));
    assert.equal(command.command, "git");
    assert.ok(command.args.every(Predicate.isString));

    const env = { ...process.env };

    for (const [key, value] of Object.entries(command.options.env ?? {})) {
      env[key] = Redacted.isRedacted(value) ? Redacted.value(value) : value;
    }

    const child = Bun.spawnSync(["git", ...command.args], {
      env,
      killSignal: "SIGKILL",
      stdin: "ignore",
      timeout: 3000,
    });

    return makeHandle({
      all: Stream.make(child.stdout, child.stderr),
      exitCode: Effect.succeed(ExitCode(child.exitCode)),
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      pid: ProcessId(child.pid),
      stderr: Stream.make(child.stderr),
      stdin: Sink.drain,
      stdout: Stream.make(child.stdout),
      unref: Effect.succeed(Effect.void),
    });
  })
);

test("hidden listing compares both live and indexed entries and does not turn sparse absence into deletion", async () => {
  const dir = repo({
    "live.txt": "base",
    "mode.txt": "base",
    "object.txt": "base",
    "sparse.txt": "base",
    "steady.txt": "base",
  });

  g(dir, "update-index", "--chmod=+x", "mode.txt");
  write(dir, "object.txt", "staged");
  g(dir, "add", "object.txt");
  write(dir, "object.txt", "base");
  g(
    dir,
    "update-index",
    "--assume-unchanged",
    "live.txt",
    "mode.txt",
    "object.txt",
    "steady.txt"
  );
  write(dir, "live.txt", "unstaged");
  g(dir, "update-index", "--skip-worktree", "sparse.txt");
  g(dir, "update-index", "--assume-unchanged", "sparse.txt");
  unlinkSync(`${dir}/sparse.txt`);
  assert.match(g(dir, "ls-files", "-v", "sparse.txt"), /^s /u);

  const result = await run(
    GitListing.use((git) => git.changes(dir, "HEAD")).pipe(
      Effect.provide(Layer.fresh(gitLayer)),
      Effect.provideService(ChildProcessSpawner, hiddenListingSpawner)
    )
  );

  assert.deepEqual(result.hidden.toSorted(), [
    "live.txt",
    "mode.txt",
    "object.txt",
  ]);
  assert.deepEqual(result.names, ["live.txt", "mode.txt", "object.txt"]);
  assert.deepEqual(result.gone, new Set());
});

test("combined listing retries with independent legacy caps only on stdout overflow", async () => {
  const dir = repo({ "[dir]/tracked": "base\n" });
  write(dir, "[dir]/? new", "extra\n");
  write(dir, "outside", "not scoped\n");

  // Share one chunk rather than allocating 256 MiB to exercise the production cap.
  const block = new Uint8Array(64 * 1024);

  const overCap = Stream.fromIterable(
    Array.from({ length: 4097 }, () => block)
  );

  const listingWithOverflow = (output: "stdout" | "stderr") =>
    run(
      Effect.gen(function* simulateOverflow() {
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
              Effect.map((handle) =>
                makeHandle({ ...handle, [output]: overCap })
              )
            );
          },
        };

        const changes = yield* Effect.gen(function* changes() {
          const listing = yield* GitListing;
          const history = yield* GitHistory;

          return yield* listing.changes(dir, yield* history.head(dir), [
            "[dir]",
          ]);
        }).pipe(
          Effect.provide(Layer.fresh(gitLayer)),
          Effect.provideService(ChildProcessSpawner, spawner),
          Effect.result
        );

        return { changes, listings };
      })
    );

  const stdout = await listingWithOverflow("stdout");
  assert.deepEqual(Result.getOrThrow(stdout.changes), {
    gone: new Set(),
    hidden: [],
    names: ["[dir]/? new"],
  });
  assert.deepEqual(stdout.listings.toSorted(), ["combined", "index", "others"]);

  const stderr = await listingWithOverflow("stderr");
  assert.deepEqual(stderr.listings, ["combined"]);
  assert.ok(Result.isFailure(stderr.changes));
  assert.equal(
    stderr.changes.failure.message,
    "git ls-files failed: stderr exceeded 268435456 bytes"
  );
});

test("split listing spends the remainder of the original deadline", async () => {
  const expired = await run(
    Effect.gen(function* listingDeadline() {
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
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped)
  );

  assert.equal(expired.message, "git ls-files failed: timed out after 120s");
});

test("working tree does not follow parent symlinks or treat a non-directory parent as a path", async () => {
  const dir = repo({ "actual/file": "bytes", parent: "not a directory" });
  symlinkSync("actual", `${dir}/linked`);

  await run(
    Worktree.use((tree) =>
      Effect.gen(function* parentPaths() {
        for (const path of ["linked/file", "parent/file"]) {
          assert.equal(yield* tree.present(dir, path), false);
          assert.equal((yield* tree.entry(dir, path)).mode, "absent");
        }

        assert.equal(yield* tree.present(dir, "actual/file"), true);
        assert.equal((yield* tree.entry(dir, "linked")).mode, "link");
      })
    )
  );
});

test("a trailing slash is not a checked-out gitlink", async () => {
  const dir = repo();
  const nested = repo({ file: "bytes" });
  g(dir, "clone", "-q", nested, "nested");
  const head = g(nested, "rev-parse", "HEAD").trim();

  await run(
    Worktree.use((tree) =>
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
    )
  );
});

test("any of the three execute bits sets Git's executable mode; write bits alone do not", async () => {
  const dir = repo();

  await Promise.all(
    [0o644, 0o744, 0o654, 0o645].map(async (mode) => {
      const octal = mode.toString(8);
      write(dir, octal, "bytes");
      chmodSync(`${dir}/${octal}`, mode);

      const entry = await run(Worktree.use((tree) => tree.entry(dir, octal)));

      assert.equal(
        entry.gitMode,
        mode === 0o644 ? "100644" : "100755",
        `mode ${octal}`
      );
    })
  );
});

test("text checkouts take executable and symlink modes from the Git index on Windows", async () => {
  const dir = repo();
  write(dir, "run", "bytes");
  write(dir, "link", "target");
  g(dir, "add", "run", "link");
  g(dir, "update-index", "--chmod=+x", "run");
  const oid = g(dir, "hash-object", "link").trim();
  g(dir, "update-index", "--cacheinfo", `120000,${oid},link`);

  const [file, link] = await run(
    Effect.gen(function* windowsEntries() {
      const paths = yield* Path.Path;

      return yield* Worktree.use((tree) =>
        Effect.all([tree.entry(dir, "run"), tree.entry(dir, "link")])
      ).pipe(
        Effect.provide(Layer.fresh(Worktree.layer)),
        Effect.provideService(Path.Path, { ...paths, sep: "\\" })
      );
    })
  );

  assert.equal(file.gitMode, "100755");
  assert.equal(link.gitMode, "120000");
  assert.deepEqual(link.buf, new TextEncoder().encode("symlink -> target\n"));
  assert.deepEqual(link.linkTarget, new TextEncoder().encode("target"));
});

test("gone paths outrank withheld presence, and ordinary signatures retain entry, mode and bytes", async () => {
  const dir = repo();
  write(dir, ".env", "secret");
  write(dir, "plain", "abc");

  await run(
    Worktree.use((tree) =>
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
    )
  );
});

test("worktree fingerprint includes the base and all signatures in sorted path order", () =>
  run(
    Worktree.use((tree) =>
      Effect.gen(function* fingerprints() {
        const ordered = { a: "file:a", b: "deleted" };

        const reversed = Object.fromEntries(
          Object.entries(ordered).toReversed()
        );

        const first = yield* tree.fingerprintOf("base", ordered);
        assert.equal(yield* tree.fingerprintOf("base", reversed), first);
        assert.notEqual(yield* tree.fingerprintOf("new-base", ordered), first);
        assert.notEqual(
          yield* tree.fingerprintOf("base", { ...ordered, b: "withheld" }),
          first
        );
      })
    )
  ));
