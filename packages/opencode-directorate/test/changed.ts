// What changed since a Git ref, and which test files that reaches by a static scan of relative imports. The controls'
// `--changed` and the `test:changed` script both read it. `node test/changed.ts [<ref>]` prints the test files;
// `--run` runs them under node --test. The ref defaults to the merge-base with v0.2.0-development.
//
// What the scan cannot see: an import whose specifier is computed, files a test reads at run time rather than imports
// (fixtures, agents/, skills/, the built dist/ bundle, the statecharts), scripts a test spawns, and dependencies under
// node_modules. A change to any of those reaches no test here; the full suite is the gate for them.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const packageRoot = fileURLToPath(new URL("..", import.meta.url));

/** The per-test timeout every node --test run of this package uses: a hang fails with its test's name. */
export const TEST_TIMEOUT_MS = 60_000;

const BASE_BRANCH = "v0.2.0-development";

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: packageRoot, encoding: "utf-8" }).trim();

/** The ref `--changed` compares against when none is given: where this branch left the base branch. */
export const defaultRef = () => git("merge-base", "HEAD", BASE_BRANCH);

/** Package-relative paths of the files that differ from `ref`: committed since, uncommitted, or untracked. */
export const changedFiles = (ref: string) => {
  const prefix = git("rev-parse", "--show-prefix");

  const lines = [
    ...git("diff", "--name-only", ref, "--", ".").split("\n"),
    ...git(
      "ls-files",
      "--others",
      "--exclude-standard",
      "--full-name",
      "."
    ).split("\n"),
  ];

  return new Set(
    lines.flatMap((line) =>
      line.startsWith(prefix) && line.length > prefix.length
        ? [line.slice(prefix.length)]
        : []
    )
  );
};

const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](?<specifier>\.{1,2}\/[^"']+)["']/gu;

/** The package files `file` (package-relative) imports by a literal relative specifier. */
const importsOf = (file: string) => {
  const absolute = path.join(packageRoot, file);

  if (!existsSync(absolute)) {
    return [];
  }

  return [...readFileSync(absolute, "utf-8").matchAll(SPECIFIER)].flatMap(
    ({ groups }) => {
      const target = path.relative(
        packageRoot,
        path.resolve(path.dirname(absolute), groups?.specifier ?? "")
      );

      return existsSync(path.join(packageRoot, target)) ? [target] : [];
    }
  );
};

/** Every package file `file` reaches through relative imports, itself included. */
export const reachedFrom = (file: string) => {
  const seen = new Set<string>();
  const pending = [file];

  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (!seen.has(next)) {
      seen.add(next);
      pending.push(...importsOf(next));
    }
  }

  return seen;
};

/** The test files (package-relative) that changed since `ref`, or import, directly or not, a file that did. */
export const affectedTests = (ref: string) => {
  const changed = changedFiles(ref);

  const tests = readdirSync(path.join(packageRoot, "test"))
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => path.join("test", name));

  return tests.filter((test) =>
    [...reachedFrom(test)].some((file) => changed.has(file))
  );
};

if (process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2);
  const run = args.includes("--run");
  const ref = args.find((arg) => !arg.startsWith("--")) ?? defaultRef();
  const tests = affectedTests(ref);

  process.stderr.write(
    `${tests.length} test file(s) reached by changes since ${ref}${tests.length > 0 ? `:\n  ${tests.join("\n  ")}` : ""}\n`
  );

  if (!run) {
    process.stdout.write(tests.map((test) => `${test}\n`).join(""));
  } else if (tests.length > 0) {
    const { status } = spawnSync(
      process.execPath,
      ["--test", `--test-timeout=${TEST_TIMEOUT_MS}`, ...tests],
      { cwd: packageRoot, stdio: "inherit" }
    );

    process.exitCode = status ?? 1;
  }
}
