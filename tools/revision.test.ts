import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolveBunCache } from "../packages/opencode-directorate/test/wire/revision.ts";
import { withRevision } from "./revision.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");

const candidatePackageRoot = path.join(
  repoRoot,
  "packages/opencode-directorate"
);

const base = { ref: "refs/tags/sem-base", repoRoot } as const;

const release = { ref: "refs/tags/v0.2.0", repoRoot } as const;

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

test("Bun cache resolution honors overrides and installed revisions reject invalid paths", async (t) => {
  const root = await mkdtemp(
    path.join(await realpath(tmpdir()), "directorate-bun-cache-")
  );

  const original = process.env.BUN_INSTALL_CACHE_DIR;

  t.after(async () => {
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
});

test("installed revision is detached, frozen, independently resolved, and removed", async () => {
  const entry = await withRevision(
    { ...release, mode: "installed" },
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

  assert.equal(existsSync(entry), false);
  assert.ok(
    !worktrees(repoRoot).includes(
      path.resolve(fileURLToPath(entry), "../../../..")
    )
  );
});

test("overlap loads distinct public source with the same installed package identities", async () => {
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

    execFileSync(process.execPath, [
      "--experimental-import-meta-resolve",
      "--input-type=module",
      "--eval",
      `import assert from "node:assert/strict";
       for (const dependency of ["effect", "xstate", "@xstate/effect", "@opencode/plugin/effect"]) {
         const [old, candidate] = process.argv.slice(1).map((entry) => import.meta.resolve(dependency, entry));
         assert.equal(old, candidate);
       }`,
      historical.entry.href,
      candidate.href,
    ]);

    const [oldModule, newModule] = await Promise.all([
      import(historical.entry.href),
      import(candidate.href),
    ]);

    assert.notEqual(oldModule.default, newModule.default);

    return historical.entry;
  });

  assert.equal(existsSync(entry), false);
});

test("callback failure and abort both remove the materialized revision", async () => {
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
      { ...base, mode: "installed", signal: controller.signal },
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
    !worktrees(repoRoot).includes(
      path.resolve(fileURLToPath(installedEntry), "../../../..")
    )
  );
});

test("a failed frozen install does not call the consumer or leave a worktree", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "directorate-revision-test-"));

  t.after(() => rm(root, { force: true, recursive: true }));
  git(root, "init");
  await writeFile(path.join(root, "package.json"), "not valid JSON");
  git(root, "add", "package.json");
  git(
    root,
    "-c",
    "user.name=Revision Test",
    "-c",
    "user.email=test@example.invalid",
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
