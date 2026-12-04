import { afterAll, onTestFinished, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { releasePin } from "../packages/opencode-directorate/test/release-pin.ts";
import { resolveBunCache } from "../packages/opencode-directorate/test/wire/revision.ts";
import { withRevision } from "./revision.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");

const candidatePackageRoot = path.join(
  repoRoot,
  "packages/opencode-directorate"
);

const release = { ref: releasePin.ref, repoRoot } as const;

const overlap = {
  ...release,
  candidatePackageRoot,
  mode: "overlap",
} as const;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const worktrees = (cwd: string) => git(cwd, "worktree", "list", "--porcelain");

const fixtureRoots: string[] = [];

afterAll(async () => {
  await Promise.all(
    fixtureRoots.map((root) => rm(root, { force: true, recursive: true }))
  );
});

// This test changes the process-wide Bun cache override.
test.serial(
  "Bun cache resolution honors overrides and installed revisions reject invalid paths",
  async () => {
    const root = await mkdtemp(
      path.join(await realpath(tmpdir()), "directorate-bun-cache-")
    );

    const original = process.env.BUN_INSTALL_CACHE_DIR;

    onTestFinished(async () => {
      if (original === undefined) {
        delete process.env.BUN_INSTALL_CACHE_DIR;
      } else {
        process.env.BUN_INSTALL_CACHE_DIR = original;
      }

      await rm(root, { force: true, recursive: true });
    });

    assert.throws(
      () => resolveBunCache(path.join(root, "missing")),
      /bun pm cache failed/u
    );
    await writeFile(path.join(root, "package.json"), "{}");
    process.env.BUN_INSTALL_CACHE_DIR = "cache with spaces";
    assert.equal(resolveBunCache(root), path.join(root, "cache with spaces"));

    await assert.rejects(
      withRevision({ ...release, mode: "installed" }, () => {
        throw new Error("delivered a revision with an invalid Bun cache");
      }),
      /Invalid Bun cache directory/u
    );
  }
);

test.concurrent("installed revision is detached, frozen, independently resolved, and removed", async () => {
  const entry = await withRevision(
    { ...release, mode: "installed", packageOnly: true },
    async (historical) => {
      assert.equal(
        historical.commit,
        git(repoRoot, "rev-parse", `${release.ref}^{commit}`)
      );

      const checkout = path.resolve(historical.packageRoot, "../..");

      assert.throws(() => git(checkout, "symbolic-ref", "--quiet", "HEAD"));
      assert.equal(git(checkout, "status", "--porcelain"), "");
      assert.deepEqual(
        await readFile(path.join(checkout, "bun.lock")),
        Buffer.from(
          `${git(repoRoot, "show", `${historical.commit}:bun.lock`)}\n`
        )
      );

      const withCandidate = createRequire(
        path.join(candidatePackageRoot, "src/index.ts")
      );

      const withHistorical = createRequire(historical.entry);
      const dep = withHistorical.resolve("effect");

      assert.ok(dep.startsWith(`${checkout}${path.sep}`), dep);
      assert.notEqual(dep, withCandidate.resolve("effect"));

      return historical.entry;
    }
  );

  const checkout = path.resolve(fileURLToPath(entry), "../../../..");
  assert.equal(existsSync(entry), false);
  assert.equal(existsSync(path.dirname(checkout)), false);
  assert.ok(!worktrees(repoRoot).includes(checkout));
});

test.concurrent("overlap loads distinct public source with the same installed package identities", async () => {
  const entry = await withRevision(overlap, async (historical) => {
    assert.equal(
      historical.commit,
      git(repoRoot, "rev-parse", `${overlap.ref}^{commit}`)
    );
    assert.equal(historical.packageRoot, candidatePackageRoot);
    assert.equal(
      path.resolve(fileURLToPath(historical.entry), "../.."),
      candidatePackageRoot
    );
    assert.deepEqual(
      await readFile(historical.entry, "utf-8"),
      `${git(repoRoot, "show", `${historical.commit}:packages/opencode-directorate/src/index.ts`)}\n`
    );

    const candidate = pathToFileURL(
      path.join(candidatePackageRoot, "src/index.ts")
    );

    for (const dependency of [
      "effect",
      "xstate",
      "@xstate/effect",
      "@opencode/plugin/effect",
    ]) {
      const resolve = (entrypoint: URL) =>
        Bun.resolveSync(dependency, path.dirname(fileURLToPath(entrypoint)));

      assert.equal(resolve(historical.entry), resolve(candidate), dependency);
    }

    const [oldModule, newModule] = await Promise.all([
      import(historical.entry.href),
      import(candidate.href),
    ]);

    assert.notEqual(oldModule.default, newModule.default);

    return historical.entry;
  });

  assert.equal(existsSync(entry), false);
});

test.concurrent("callback failure and abort both remove the materialized revision", async () => {
  const root = await mkdtemp(
    path.join(await realpath(tmpdir()), "directorate-revision-abort-")
  );

  fixtureRoots.push(root);
  git(root, "init", "--template=");
  await writeFile(
    path.join(root, "package.json"),
    '{\n  "name": "revision-abort-fixture",\n  "private": true\n}\n'
  );
  git(root, "add", "package.json");
  git(
    root,
    "-c",
    "user.name=Revision Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "Minimal frozen fixture"
  );

  const reason = new Error("stop revision");
  const controller = new AbortController();

  let overlapEntry: URL | undefined;
  let installedEntry: URL | undefined;

  await assert.rejects(
    withRevision(overlap, ({ entry }) => {
      overlapEntry = entry;

      throw reason;
    }),
    reason
  );
  await assert.rejects(
    withRevision(
      {
        mode: "installed",
        ref: "HEAD",
        repoRoot: root,
        signal: controller.signal,
      },
      ({ entry }) => {
        installedEntry = entry;
        controller.abort(reason);

        return Promise.resolve();
      }
    ),
    reason
  );
  assert.ok(overlapEntry);
  assert.ok(installedEntry);
  assert.equal(existsSync(overlapEntry), false);
  assert.equal(existsSync(installedEntry), false);
  assert.ok(
    !worktrees(root).includes(
      path.resolve(fileURLToPath(installedEntry), "../../../..")
    )
  );
});

test.concurrent("a failed frozen install does not call the consumer or leave a worktree", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "directorate-revision-test-"));

  fixtureRoots.push(root);
  git(root, "init", "--template=");
  await writeFile(path.join(root, "package.json"), "not valid JSON");
  git(root, "add", "package.json");
  git(
    root,
    "-c",
    "user.name=Revision Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "Broken manifest"
  );

  const before = worktrees(root);

  await assert.rejects(
    withRevision({ mode: "installed", ref: "HEAD", repoRoot: root }, () => {
      throw new Error(
        "delivered a revision without a successful frozen install"
      );
    }),
    /bun install --frozen-lockfile/u
  );
  assert.equal(worktrees(root), before);
});
