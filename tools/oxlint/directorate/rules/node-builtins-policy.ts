export interface PermanentAllowance {
  readonly allowedMembers: "default" | readonly string[];
  readonly module: string;
  readonly path: string;
  readonly reason: string;
}

export interface RatchetEntry {
  readonly modules: readonly string[];
  readonly path: string;
}

const tests = "packages/opencode-directorate/test";

/**
 * Narrow, member-scoped permanent Node built-in boundaries where no faithful
 * Effect or Bun/Web substitute exists. Kept sorted alphabetically by
 * `(path, module)`.
 */
export const PERMANENT_ALLOWANCES: readonly PermanentAllowance[] = [
  {
    allowedMembers: ["hostname"],
    module: "node:os",
    path: "packages/opencode-directorate/src/platform/process-identity.ts",
    reason:
      "Live host identity adapter (Effect NodeServices provides no OS hostname).",
  },
  {
    allowedMembers: "default",
    module: "node:assert/strict",
    path: `${tests}/**`,
    reason:
      "Test assertion protocol (controls reporter AssertionError pins, property shrinking, and TypeScript asserts narrowing).",
  },
  {
    allowedMembers: "default",
    module: "node:path",
    path: `${tests}/**`,
    reason:
      "Native synchronous path operations for test tooling, runner entry points, and fixture setup; Effect callbacks require Path.Path.",
  },
  {
    allowedMembers: [
      "accessSync",
      "BigIntStats",
      "constants",
      "Dirent",
      "lstatSync",
      "mkdirSync",
      "readdirSync",
      "readFileSync",
      "realpathSync",
      "renameSync",
      "rmSync",
      "statSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/cached-git-spawner.ts`,
    reason:
      "Synchronous cache validation and publication use exact file identity, including bigint ctimeNs, access checks, and directory entry types.",
  },
  {
    allowedMembers: ["devNull"],
    module: "node:os",
    path: `${tests}/cached-git-spawner.ts`,
    reason:
      "Passes the native null device to Git for neutral system configuration.",
  },
  {
    allowedMembers: [
      "copyFileSync",
      "existsSync",
      "mkdirSync",
      "renameSync",
      "rmSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/changed.test.ts`,
    reason:
      "Prepares and mutates the on-disk TypeScript source graph and Git worktree synchronously between discovery calls.",
  },
  {
    allowedMembers: ["devNull"],
    module: "node:os",
    path: `${tests}/changed.test.ts`,
    reason: "Suppresses external Git config in the worktree fixture.",
  },
  {
    allowedMembers: ["readdirSync", "readFileSync", "statSync"],
    module: "node:fs",
    path: `${tests}/changed.ts`,
    reason:
      "Synchronous test selection scans source text, directory entries, and present file paths before worker launch.",
  },
  {
    allowedMembers: [
      "copyFileSync",
      "mkdirSync",
      "readdirSync",
      "readFileSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/ci/run.test.ts`,
    reason:
      "Prepares and inspects synchronous fixture files in isolated runner trees.",
  },
  {
    allowedMembers: ["mkdtempSync", "readFileSync", "rmSync", "statSync"],
    module: "node:fs",
    path: `${tests}/ci/run.ts`,
    reason:
      "Synchronous runner validates the JUnit report and fixture filesystem before removing its shared scratch tree.",
  },
  {
    allowedMembers: ["devNull", "tmpdir"],
    module: "node:os",
    path: `${tests}/ci/run.ts`,
    reason:
      "Uses the native null device for Git and the OS temp root for a runner-owned JUnit directory.",
  },
  {
    allowedMembers: ["readFileSync"],
    module: "node:fs",
    path: `${tests}/contracts.test.ts`,
    reason:
      "Reads the golden corpus as text inside synchronous codec and schema coverage tests.",
  },
  {
    allowedMembers: [
      "copyFileSync",
      "existsSync",
      "mkdirSync",
      "mkdtempSync",
      "readdirSync",
      "readFileSync",
      "rmSync",
      "symlinkSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/controls/harness.test.ts`,
    reason:
      "Builds synchronous subprocess fixture trees and inspects or removes them after their child processes exit.",
  },
  {
    allowedMembers: ["tmpdir"],
    module: "node:os",
    path: `${tests}/controls/harness.test.ts`,
    reason:
      "Roots subprocess fixtures whose lifetime extends through the suite's pending-child teardown.",
  },
  {
    allowedMembers: [
      "cpSync",
      "existsSync",
      "linkSync",
      "mkdirSync",
      "readdirSync",
      "readFileSync",
      "rmSync",
      "statSync",
      "symlinkSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/controls/run.ts`,
    reason:
      "Builds synchronous mutation overlays and compiler input trees with copied files, hard links, and preserved symlinks.",
  },
  {
    allowedMembers: ["availableParallelism"],
    module: "node:os",
    path: `${tests}/controls/run.ts`,
    reason:
      "Sizes the control worker pool to the CPUs available to the process.",
  },
  {
    allowedMembers: ["mkdirSync", "writeFileSync"],
    module: "node:fs",
    path: `${tests}/dispatch-services/dispatch-fixes.test.ts`,
    reason:
      "Creates and modifies source files between synchronous Git fixture commits.",
  },
  {
    allowedMembers: [
      "appendFileSync",
      "cpSync",
      "existsSync",
      "lstatSync",
      "mkdtempSync",
      "readFileSync",
      "renameSync",
      "rmSync",
    ],
    module: "node:fs",
    path: `${tests}/git-fixture.ts`,
    reason:
      "Builds and atomically publishes synchronous Git templates, preserving verbatim symlink targets and rejecting non-regular config entries.",
  },
  {
    allowedMembers: ["chmodSync", "symlinkSync", "unlinkSync"],
    module: "node:fs",
    path: `${tests}/git-tools/git-listing.test.ts`,
    reason:
      "Mutates filesystem mode and symlink metadata in real Git worktrees before comparing the index and worktree.",
  },
  {
    allowedMembers: ["runInThisContext"],
    module: "node:vm",
    path: `${tests}/gui-bundle.ts`,
    reason:
      "Evaluates the packed CommonJS GUI bundle with an injected host-module require allowlist.",
  },
  {
    allowedMembers: [
      "chmodSync",
      "mkdirSync",
      "mkdtempSync",
      "readFileSync",
      "readdirSync",
      "realpathSync",
      "rmSync",
      "statSync",
      "symlinkSync",
      "utimesSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/harness.test.ts`,
    reason:
      "Compares real Git and cached Git with synchronous worktree mutations and native inode, mode, and timestamp witnesses.",
  },
  {
    allowedMembers: ["devNull"],
    module: "node:os",
    path: `${tests}/harness.test.ts`,
    reason:
      "Pins the Git cache's handling of configuration supplied through the native null device.",
  },
  {
    allowedMembers: [
      "existsSync",
      "mkdirSync",
      "mkdtempSync",
      "realpathSync",
      "rmSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/harness.ts`,
    reason:
      "Owns shared synchronous state and worktree templates from module load through process teardown.",
  },
  {
    allowedMembers: ["tmpdir"],
    module: "node:os",
    path: `${tests}/harness.ts`,
    reason:
      "Roots runner-owned shared state and Git template copies in the native temp directory.",
  },
  {
    allowedMembers: ["chmodSync", "readFileSync", "writeFileSync"],
    module: "node:fs",
    path: `${tests}/native-compiler-lifecycle.test.ts`,
    reason:
      "Builds an executable compiler wrapper and reads the PID witness synchronously when observing child startup.",
  },
  {
    allowedMembers: ["mkdirSync", "writeFileSync"],
    module: "node:fs",
    path: `${tests}/overlap/restart.ts`,
    reason:
      "Seeds fixed on-disk records synchronously before running the historical and candidate workers.",
  },
  {
    allowedMembers: ["tmpdir"],
    module: "node:os",
    path: `${tests}/overlap/stuck-worker.ts`,
    reason:
      "Asserts that the real worker's OS temp directory resolves inside its isolated root.",
  },
  {
    allowedMembers: [
      "cpSync",
      "existsSync",
      "mkdirSync",
      "readdirSync",
      "readFileSync",
      "renameSync",
      "symlinkSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/package-contract.test.ts`,
    reason:
      "Builds and inspects synchronous pack staging trees while preserving filesystem layout and dependency links.",
  },
  {
    allowedMembers: ["isBuiltin"],
    module: "node:module",
    path: `${tests}/package-fixtures/tui-resolver.mjs`,
    reason:
      "Exact Node built-in module classifier inside the simulated Bun.plugin resolver hook.",
  },
  {
    allowedMembers: ["AsyncLocalStorage"],
    module: "node:async_hooks",
    path: `${tests}/plugin-core/hook-bounds.test.ts`,
    reason:
      "Correlates concurrent Promise hook invocations to their per-invocation Effect DiskEntry notifier.",
  },
  {
    allowedMembers: ["readFileSync", "writeFileSync"],
    module: "node:fs",
    path: `${tests}/plugin-core/hook-bounds.test.ts`,
    reason:
      "Takes byte snapshots around hook installation and changes the settings file without yielding between fixture edits.",
  },
  {
    allowedMembers: [
      "cpSync",
      "mkdirSync",
      "readdirSync",
      "readFileSync",
      "statSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/plugin-core/plugin-setup.test.ts`,
    reason:
      "Prepares plugin entry fixtures and compares their content, permissions, and directory layout synchronously.",
  },
  {
    allowedMembers: [
      "appendFileSync",
      "readFileSync",
      "statSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/plugin-lifecycle/git-fixture.test.ts`,
    reason:
      "Verifies inode independence and exact bytes as synchronous Git fixture copies are edited.",
  },
  {
    allowedMembers: ["readFileSync", "writeFileSync"],
    module: "node:fs",
    path: `${tests}/plugin-lifecycle/review-actor-handover.test.ts`,
    reason:
      "Rewrites a held review record through the synchronous handover fixture before releasing the next actor.",
  },
  {
    allowedMembers: [
      "mkdirSync",
      "readFileSync",
      "rmSync",
      "utimesSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/plugin-lifecycle/settings-standby.test.ts`,
    reason:
      "Installs and removes foreign lease fixtures with pinned mtimes and checks settings bytes during standby.",
  },
  {
    allowedMembers: ["hostname"],
    module: "node:os",
    path: `${tests}/plugin-lifecycle/settings-standby.test.ts`,
    reason:
      "Writes the real host identity into foreign lease fixtures the plugin reads.",
  },
  {
    allowedMembers: ["readFileSync", "statSync"],
    module: "node:fs",
    path: `${tests}/plugin-review/children.test.ts`,
    reason:
      "Reads persisted child records and checks file identity in the synchronous observation helpers.",
  },
  {
    allowedMembers: ["mkdirSync", "readFileSync", "statSync", "writeFileSync"],
    module: "node:fs",
    path: `${tests}/plugin-review/recovery.test.ts`,
    reason:
      "Seeds persisted recovery records and compares their bytes and file metadata across reload.",
  },
  {
    allowedMembers: [
      "mkdirSync",
      "readdirSync",
      "readFileSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/plugin-review/session.test.ts`,
    reason:
      "Stages on-disk review and session fixtures synchronously and inspects the resulting persisted records.",
  },
  {
    allowedMembers: ["mkdirSync", "readFileSync", "rmSync", "writeFileSync"],
    module: "node:fs",
    path: `${tests}/plugin-settings.test.ts`,
    reason:
      "Synchronously sets up and clears real settings files and reads exact stored JSON across activation.",
  },
  {
    allowedMembers: ["readFileSync", "writeFileSync"],
    module: "node:fs",
    path: `${tests}/plugin-support.ts`,
    reason:
      "Provides synchronous on-disk seal and settings fixtures used by plugin lifecycle tests.",
  },
  {
    allowedMembers: ["mkdirSync", "unlinkSync", "writeFileSync"],
    module: "node:fs",
    path: `${tests}/records-store/records-find.test.ts`,
    reason:
      "Builds intact and damaged on-disk record fixtures before the Effect store opens them.",
  },
  {
    allowedMembers: [
      "existsSync",
      "mkdirSync",
      "readFileSync",
      "readdirSync",
      "rmSync",
      "symlinkSync",
      "utimesSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/records-store/records-fixes.test.ts`,
    reason:
      "Stages interrupted writes, symlinks, and stale lock timestamps and inspects real files at the fault boundaries.",
  },
  {
    allowedMembers: ["existsSync", "readFileSync", "statSync", "writeFileSync"],
    module: "node:fs",
    path: `${tests}/records-store/records-journal.test.ts`,
    reason:
      "Witnesses synchronous crash-recovery states, including exact bytes and native file permissions.",
  },
  {
    allowedMembers: [
      "existsSync",
      "mkdirSync",
      "readdirSync",
      "readFileSync",
      "symlinkSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/records-store/settings-store.test.ts`,
    reason:
      "Stages real settings paths and symlinks, and checks the filesystem state around writes and recovery.",
  },
  {
    allowedMembers: [
      "chmodSync",
      "mkdirSync",
      "mkdtempSync",
      "readFileSync",
      "realpathSync",
      "rmSync",
      "symlinkSync",
      "unlinkSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/review-support.ts`,
    reason:
      "Owns process-lifetime synchronous review Git templates and supports the capture, render, and target fixtures until their migration.",
  },
  {
    allowedMembers: ["tmpdir"],
    module: "node:os",
    path: `${tests}/review-support.ts`,
    reason:
      "Roots shared review state and synchronous Git templates until process exit.",
  },
  {
    allowedMembers: ["mkdirSync", "mkdtempSync", "readFileSync", "rmSync"],
    module: "node:fs",
    path: `${tests}/run.ts`,
    reason:
      "Plans and dispatches tests from synchronous source scans and owns the per-run fixture cache.",
  },
  {
    allowedMembers: ["availableParallelism", "devNull", "tmpdir"],
    module: "node:os",
    path: `${tests}/run.ts`,
    reason:
      "Sizes the test shard pool and sets the native Git null device and runner cache root.",
  },
  {
    allowedMembers: ["parseArgs"],
    module: "node:util",
    path: `${tests}/run.ts`,
    reason:
      "Parses the synchronous CLI's flags, positional arguments, and tokens.",
  },
  {
    allowedMembers: ["mkdtempSync", "realpathSync", "rmSync"],
    module: "node:fs",
    path: `${tests}/scratch.ts`,
    reason:
      "Synchronous test- and suite-owned scratch directories with registered recursive cleanup.",
  },
  {
    allowedMembers: ["tmpdir"],
    module: "node:os",
    path: `${tests}/scratch.ts`,
    reason:
      "Roots synchronous test scratch directories in the OS temp directory.",
  },
  {
    allowedMembers: [
      "mkdirSync",
      "readFileSync",
      "rmSync",
      "utimesSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/ship-lifecycle/station.test.ts`,
    reason:
      "Installs and removes real foreign leases with pinned timestamps and inspects state between Station transitions.",
  },
  {
    allowedMembers: ["hostname"],
    module: "node:os",
    path: `${tests}/ship-lifecycle/station.test.ts`,
    reason:
      "Pins the lease witness to the real host identity used by the Station.",
  },
  {
    allowedMembers: ["ChildProcess"],
    module: "node:child_process",
    path: `${tests}/typescript-project.ts`,
    reason:
      "Identifies the third-party TypeScript API's private spawned ChildProcess instance.",
  },
  {
    allowedMembers: ["once"],
    module: "node:events",
    path: `${tests}/typescript-project.ts`,
    reason:
      "Awaits private TypeScript API child-process exit because API.close() resolves before exit.",
  },
  {
    allowedMembers: ["readFileSync"],
    module: "node:fs",
    path: `${tests}/wire/cases.ts`,
    reason:
      "Exposes the frozen corpus as synchronous fixture text for cross-release wire requests.",
  },
  {
    allowedMembers: ["hostname"],
    module: "node:os",
    path: `${tests}/wire/lease.ts`,
    reason:
      "Matches the real machine hostname written by the frozen historical v0.2.2 lease worker.",
  },
  {
    allowedMembers: [
      "copyFileSync",
      "existsSync",
      "mkdirSync",
      "mkdtempSync",
      "readFileSync",
      "renameSync",
      "rmSync",
      "writeFileSync",
    ],
    module: "node:fs",
    path: `${tests}/wire/revisions.ts`,
    reason:
      "Publishes the shared revision cache atomically and copies the historical worker adapter before spawning it.",
  },
  {
    allowedMembers: ["tmpdir"],
    module: "node:os",
    path: `${tests}/wire/revisions.ts`,
    reason:
      "Keeps the shared cross-release revision cache under the native temp root.",
  },
  {
    allowedMembers: ["mkdirSync", "readFileSync", "writeFileSync"],
    module: "node:fs",
    path: `${tests}/wire/suite.ts`,
    reason:
      "Builds real directory and malformed ZIP fixtures through synchronous byte manipulation.",
  },
];

/** Remaining Track P2-B references. Delete each entry as its test migrates. */
export const RATCHET_BASELINE: readonly RatchetEntry[] = [
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: `${tests}/git-tools/seal-fixes.test.ts`,
  },
  {
    modules: ["node:os"],
    path: `${tests}/review-capture-suite/review-capture.test.ts`,
  },
  {
    modules: ["node:path"],
    path: `${tests}/review-capture-suite/review-render.test.ts`,
  },
  {
    modules: ["node:os", "node:path"],
    path: `${tests}/review-refresh-suite/review-targets.test.ts`,
  },
];

const RATCHET_INDEX: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  RATCHET_BASELINE.map((entry) => [entry.path, new Set(entry.modules)])
);

export const isGlobAllowance = (allowance: PermanentAllowance) =>
  allowance.path.endsWith("/**");

export const matchesAllowancePath = (
  allowancePath: string,
  relativePath: string
) =>
  allowancePath.endsWith("/**")
    ? relativePath.startsWith(allowancePath.slice(0, -2))
    : allowancePath === relativePath;

export const findPermanentAllowance = (
  relativePath: string,
  canonicalModule: string
): PermanentAllowance | undefined =>
  PERMANENT_ALLOWANCES.find(
    (allowance) =>
      allowance.module === canonicalModule &&
      matchesAllowancePath(allowance.path, relativePath)
  );

export const isRatcheted = (relativePath: string, canonicalModule: string) =>
  RATCHET_INDEX.get(relativePath)?.has(canonicalModule) ?? false;
