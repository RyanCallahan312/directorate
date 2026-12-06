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
    path: "packages/opencode-directorate/test/**",
    reason:
      "Test assertion protocol (controls reporter AssertionError pins, property shrinking, and TypeScript asserts narrowing).",
  },
  {
    allowedMembers: ["runInThisContext"],
    module: "node:vm",
    path: "packages/opencode-directorate/test/gui-bundle.ts",
    reason:
      "Evaluates the packed CommonJS GUI bundle with an injected host-module require allowlist.",
  },
  {
    allowedMembers: ["isBuiltin"],
    module: "node:module",
    path: "packages/opencode-directorate/test/package-fixtures/tui-resolver.mjs",
    reason:
      "Exact Node built-in module classifier inside the simulated Bun.plugin resolver hook.",
  },
  {
    allowedMembers: ["AsyncLocalStorage"],
    module: "node:async_hooks",
    path: "packages/opencode-directorate/test/plugin-core/hook-bounds.test.ts",
    reason:
      "Correlates concurrent Promise hook invocations to their per-invocation Effect DiskEntry notifier.",
  },
  {
    allowedMembers: ["mkdtempSync", "realpathSync", "rmSync"],
    module: "node:fs",
    path: "packages/opencode-directorate/test/scratch.ts",
    reason:
      "Single test-owned synchronous temp-directory helper with immediate onTestFinished cleanup (Bun has no native mkdtemp/recursive rm/realpath).",
  },
  {
    allowedMembers: ["tmpdir"],
    module: "node:os",
    path: "packages/opencode-directorate/test/scratch.ts",
    reason:
      "Roots synchronous test-owned scratch directories in the OS temp directory.",
  },
  {
    allowedMembers: "default",
    module: "node:path",
    path: "packages/opencode-directorate/test/scratch.ts",
    reason:
      "Joins the scratch directory prefix onto os.tmpdir() for synchronous test-owned temp directories.",
  },
  {
    allowedMembers: ["ChildProcess"],
    module: "node:child_process",
    path: "packages/opencode-directorate/test/typescript-project.ts",
    reason:
      "Identifies the third-party TypeScript API's private spawned ChildProcess instance.",
  },
  {
    allowedMembers: ["once"],
    module: "node:events",
    path: "packages/opencode-directorate/test/typescript-project.ts",
    reason:
      "Awaits private TypeScript API child-process exit because API.close() resolves before exit.",
  },
  {
    allowedMembers: ["hostname"],
    module: "node:os",
    path: "packages/opencode-directorate/test/wire/lease.ts",
    reason:
      "Matches the real machine hostname written by the frozen historical v0.2.2 lease worker.",
  },
];

/**
 * Transitional ratchet baseline of remaining `(path, canonicalModule)` Node
 * built-in references. No new entries may be added; migration commits delete
 * completed entries until this table is empty.
 * Kept sorted alphabetically by `path` and `modules`.
 */
export const RATCHET_BASELINE: readonly RatchetEntry[] = [
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/arbitraries/boundaries.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/arbitraries/project-sources.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/arbitraries/source-fixtures.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/architecture-graph.test.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/architecture-graph.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/architecture-policy.test.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/boundary-types.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/cached-git-spawner.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/changed.test.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:path"],
    path: "packages/opencode-directorate/test/changed.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/ci/run.test.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/ci/run.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/client-signatures.ts",
  },
  {
    modules: ["node:fs"],
    path: "packages/opencode-directorate/test/contracts.test.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/controls/harness.test.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/controls/run.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/dispatch-services/dispatch-fixes.test.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/dispatch-services/dispatch-wait.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/dispatch-services/mailroom-pump-disposition.test.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/dispatch-services/settings-prefix.test.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/dispatch-services/tool-name.test.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/env.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:path"],
    path: "packages/opencode-directorate/test/git-fixture.ts",
  },
  {
    modules: ["node:fs"],
    path: "packages/opencode-directorate/test/git-tools/git-listing.test.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/git-tools/platform-git.test.ts",
  },
  {
    modules: ["node:fs"],
    path: "packages/opencode-directorate/test/git-tools/seal-aggregate.test.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/git-tools/seal-fixes.test.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/harness.test.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/harness.ts",
  },
  {
    modules: ["node:fs/promises", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/host-tool-context.test.ts",
  },
  {
    modules: ["node:fs/promises", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/host-tool-context/refresh.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/inmemory-runtime/records-lease-schedules.property.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/machine-protocol/binding-schedules.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/machine-protocol/periphery.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/machine-protocol/review.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/machine-routing/binding-commit.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/machine-routing/holding.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/machines-inventory.test.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/memory-fs.ts",
  },
  {
    modules: ["node:util"],
    path: "packages/opencode-directorate/test/memory-log.ts",
  },
  {
    modules: ["node:fs", "node:module", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/native-compiler-lifecycle.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/overlap/restart.ts",
  },
  {
    modules: ["node:child_process", "node:events", "node:os"],
    path: "packages/opencode-directorate/test/overlap/stuck-worker.ts",
  },
  {
    modules: ["node:fs/promises", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/overlap/worker.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:path", "node:util"],
    path: "packages/opencode-directorate/test/package-contract.test.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/package-fixtures/tui-resolver.mjs",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-core/chaos.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-core/hook-bounds.test.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-core/plugin-setup.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-lifecycle/git-fixture.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-lifecycle/plugin-root.test.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-lifecycle/review-actor-handover.test.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/plugin-lifecycle/review-commands.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-lifecycle/review-filing.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-lifecycle/review-reads.test.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/plugin-lifecycle/settings-standby.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-review/children.test.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-review/core.test.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/plugin-review/recovery.test.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-review/session.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-settings.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/plugin-support.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/port-policy.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/process-claims.ts",
  },
  {
    modules: ["node:util"],
    path: "packages/opencode-directorate/test/property.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/records-lease.test.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/records-store/agents-access.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/records-store/records-export.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/records-store/records-find.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/records-store/records-fixes.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/records-store/records-journal.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/records-store/settings-store.test.ts",
  },
  {
    modules: ["node:os"],
    path: "packages/opencode-directorate/test/review-capture-suite/review-capture.test.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/review-capture-suite/review-render.test.ts",
  },
  {
    modules: ["node:os", "node:path"],
    path: "packages/opencode-directorate/test/review-refresh-suite/review-targets.test.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/review-services/review-actor-port.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/review-services/review-capture-commit.test.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/review-services/review-fixture.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/review-services/review-launches.test.ts",
  },
  {
    modules: ["node:child_process", "node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/review-support.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path", "node:util"],
    path: "packages/opencode-directorate/test/run.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/sessions-port.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/ship-lifecycle/station.test.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/smoke-bun.test.ts",
  },
  {
    modules: ["node:fs"],
    path: "packages/opencode-directorate/test/surface.test.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/surface.ts",
  },
  {
    modules: ["node:path"],
    path: "packages/opencode-directorate/test/typescript-project.ts",
  },
  {
    modules: ["node:child_process", "node:fs"],
    path: "packages/opencode-directorate/test/wire/archive.ts",
  },
  {
    modules: ["node:fs"],
    path: "packages/opencode-directorate/test/wire/cases.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/wire/codecs.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/wire/export.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/wire/lease.ts",
  },
  {
    modules: ["node:fs", "node:path"],
    path: "packages/opencode-directorate/test/wire/pair.ts",
  },
  {
    modules: [
      "node:child_process",
      "node:fs",
      "node:fs/promises",
      "node:os",
      "node:path",
    ],
    path: "packages/opencode-directorate/test/wire/revision.ts",
  },
  {
    modules: [
      "node:fs",
      "node:os",
      "node:path",
      "node:readline",
      "node:stream",
    ],
    path: "packages/opencode-directorate/test/wire/revisions.ts",
  },
  {
    modules: ["node:fs", "node:os", "node:path"],
    path: "packages/opencode-directorate/test/wire/suite.ts",
  },
  {
    modules: ["node:readline"],
    path: "packages/opencode-directorate/test/wire/worker.ts",
  },
  {
    modules: ["node:fs/promises", "node:path"],
    path: "packages/opencode-directorate/test/worker-lifecycle.test.ts",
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
