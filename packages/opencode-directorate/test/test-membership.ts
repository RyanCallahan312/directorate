import path from "node:path";

import { controlOnlyTests, runtimeTestSource } from "./changed.ts";

const packageDirectory = "packages/opencode-directorate";
const packageTests = `${packageDirectory}/test`;
const skillScripts = ".agents/skills/model-based-testing/scripts";
const vendoredRules = "tools/oxlint/anti-slop/";

const scan = (directory: string, pattern: string) =>
  [...new Bun.Glob(pattern).scanSync({ cwd: directory, dot: true })]
    .map((file) => file.replaceAll(path.sep, "/"))
    .toSorted();

export interface TestEntrypoints {
  // Repository-relative filenames, after the runner expands any job globs.
  readonly bun: readonly string[];
  readonly node: readonly string[];
}

const inTestTree = (file: string) =>
  [packageTests, "tools", skillScripts].some((root) =>
    file.startsWith(`${root}/`)
  ) && !file.startsWith(vendoredRules);

const coverage = (directory: string, entries: TestEntrypoints) => {
  const sources = new Map<
    string,
    { readonly imports: readonly string[]; readonly registersTests: boolean }
  >();

  const sourceOf = (file: string) => {
    const cached = sources.get(file);

    if (cached !== undefined) {
      return cached;
    }

    const absolute = path.resolve(directory, file);
    const { imports, registersTests } = runtimeTestSource(absolute);
    const targets = [];

    for (const specifier of imports) {
      let target: string;

      try {
        const [pathname = specifier] = specifier.split(/[?#]/u, 1);
        target = Bun.resolveSync(pathname, path.dirname(absolute));
      } catch {
        // A broken import cannot supply membership for any test file.
        continue;
      }

      const relative = path
        .relative(directory, target)
        .replaceAll(path.sep, "/");

      if (inTestTree(relative) && /\.(?:ts|m?[jt]s)$/u.test(relative)) {
        targets.push(relative);
      }
    }

    const source = { imports: targets, registersTests };
    sources.set(file, source);

    return source;
  };

  const reachedFrom = (files: readonly string[]) => {
    const reached = new Set<string>();
    const pending = [...files];

    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
      if (!reached.has(file)) {
        reached.add(file);
        pending.push(...sourceOf(file).imports);
      }
    }

    return reached;
  };

  const direct = new Set([...entries.bun, ...entries.node]);
  const runtime = reachedFrom(entries.bun);

  return (file: string) =>
    direct.has(file) ||
    (runtime.has(file) &&
      reachedFrom([file])
        .values()
        .some((target) => sourceOf(target).registersTests));
};

export const unassignedToolTests = (
  directory: string,
  entries: TestEntrypoints
) => {
  const covered = coverage(directory, entries);

  return [
    ...scan(directory, "tools/**/*.test.{ts,js,mjs}").filter(
      (file) => !file.startsWith(vendoredRules)
    ),
    ...scan(directory, `${skillScripts}/*.test.*`),
  ]
    .filter((file) => !covered(file))
    .toSorted();
};

export const packageTestMembershipIssues = (
  directory: string,
  entries: TestEntrypoints,
  splitWrappers: ReadonlyMap<string, readonly string[]>
) => {
  const covered = coverage(directory, entries);
  const inventory = scan(directory, `${packageTests}/**/*.test.{ts,js,mjs}`);

  const issues = scan(
    directory,
    `${packageDirectory}/src/**/*.test.{ts,js,mjs}`
  ).map(
    (file) =>
      `${file.slice(packageDirectory.length + 1)} is outside the package test tree. Move it under test/ and register it in a runnable suite or wrapper in test/run.ts.`
  );

  for (const file of inventory) {
    const relative = file.slice(packageDirectory.length + 1);

    if (controlOnlyTests.has(relative)) {
      if (covered(file)) {
        issues.push(
          `${relative} is classified as control-only but is run by a normal test job.`
        );
      }

      continue;
    }

    if (covered(file)) {
      continue;
    }

    const shards = splitWrappers.get(relative);

    if (shards !== undefined && shards.length > 0) {
      const missing = shards.filter(
        (shard) => !covered(`${packageDirectory}/${shard}`)
      );

      if (missing.length > 0) {
        issues.push(
          `${relative} has unexecuted split shards: ${missing.join(", ")}. Register the missing shards in the package jobs in test/run.ts.`
        );
      }

      continue;
    }

    const [folder] = relative.slice("test/".length).split("/");
    const wrapper = `test/${folder}.test.ts`;

    const advice = inventory.includes(`${packageDirectory}/${wrapper}`)
      ? `Add a runtime import in ${wrapper} (or its executed wrapper), or move it to a top-level test/*.test.ts suite entry in test/run.ts.`
      : "Import it from a runnable test/*.test.ts wrapper, or move it to a top-level test/*.test.ts suite entry in test/run.ts.";

    issues.push(
      `${relative} is not executed by the package or tools test jobs. ${advice}`
    );
  }

  return issues;
};
