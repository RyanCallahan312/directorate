// Negative controls: each re-introduces one defect into a throwaway copy of the package and requires the tests that
// guard the rule to fail; once per run, those tests must pass on an unmutated copy. `bun test/controls/run.ts`
// (`bun run controls`) runs them all and prints a Markdown report; `--ci` runs all in strict mode.
// `--only <id>[,<id>…]` (or `--id`) runs some, `--tier contract|regression` filters by tier,
// `--changed [<ref>]` selects by changed inputs,
// `--jobs <n>` bounds the parallelism, `--verbose` prints each mutated run's output, and `--keep` leaves the
// throwaway copies in place. `--applies` checks mutation matches, pristine guard runs, and both compile twins.
// Exits non-zero when a control is not caught, is caught only by a test
// timing out, runs past its time limit, a mutation no longer applies, or the baseline fails.
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";

import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Predicate,
  Cause,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Semaphore,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";

import {
  changedFiles,
  controlsFallback,
  defaultRef,
  reachedFrom,
  TEST_TIMEOUT_MS,
} from "../changed.ts";
import { isolatedTestEnv } from "../env.ts";
import { runAsync } from "../process.ts";
import { controls } from "./catalog.ts";
import type { CompileGuard, Control, Guard } from "./control.ts";
import {
  assertionsBeforeTeardown,
  caseIdOf,
  parseBunReport,
  stableId,
} from "./reporter.ts";
import type { Reported } from "./reporter.ts";

const packageRoot = path.resolve(import.meta.dirname, "../..");
const repoRoot = path.resolve(packageRoot, "../..");
const fixturesDir = "test/controls/fixtures";
const baseConfig = "tsconfig.base.json";

/** How long one guarded run may take, wall clock, before it is killed and its control reported by name. */
const DEFAULT_TIMEOUT_MS = 90_000;

const ids = new Set<string>();

for (const { id } of controls) {
  if (ids.has(id)) {
    process.stderr.write(`duplicate control id: ${id}\n`);
    process.exit(2);
  }

  ids.add(id);
}

// ---------- arguments ----------

const argument = (name: string) => {
  const at = process.argv.indexOf(name);

  return at === -1 ? undefined : process.argv[at + 1];
};

/** A comma-separated argument's entries. */
const list = (name: string) =>
  argument(name)
    ?.split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

const onlyFlag = process.argv.includes("--id") ? "--id" : "--only";
const only = list(onlyFlag);
const tier = argument("--tier");

if (process.argv.includes("--only") && onlyFlag === "--id") {
  process.stderr.write("use either --only or --id, not both\n");
  process.exit(2);
}

if (
  process.argv.includes(onlyFlag) &&
  (!(only !== undefined && only.length > 0) ||
    argument(onlyFlag)?.startsWith("--") === true)
) {
  process.stderr.write(`${onlyFlag} requires a control id\n`);
  process.exit(2);
}

if (
  process.argv.includes("--tier") &&
  tier !== "contract" &&
  tier !== "regression"
) {
  process.stderr.write("--tier requires contract or regression\n");
  process.exit(2);
}

const ci = process.argv.includes("--ci");
const applies = process.argv.includes("--applies");

const jobs = Number(
  argument("--jobs") ?? Math.max(2, availableParallelism() - 2)
);

if (
  !Number.isSafeInteger(jobs) ||
  jobs < 1 ||
  (process.argv.includes("--jobs") && argument("--jobs") === undefined)
) {
  process.stderr.write("--jobs requires a positive integer\n");
  process.exit(2);
}

if (
  ci &&
  ["--only", "--id", "--tier", "--changed", "--applies"].some((flag) =>
    process.argv.includes(flag)
  )
) {
  process.stderr.write(
    "--ci requires a full run; omit --only, --id, --tier, --changed, and --applies\n"
  );
  process.exit(2);
}

const keep = process.argv.includes("--keep");

const verbose = process.argv.includes("--verbose");

const unknown = (only ?? []).filter((id) => !ids.has(id));

if (unknown.length > 0) {
  process.stderr.write(`unknown control: ${unknown.join(", ")}\n`);
  process.exit(2);
}

const ID = /^(?<family>[A-Z])(?<n>\d+)(?<suffix>\w*)$/u;

/**
 * Plan §7's controls first, then the Directive's findings, its leads, the conformance audit's, the integration lane's, the
 * final audit's defects (F), its Binding, hint, N-item, lease, and matrix controls (B, H, N, Z, M), and the acceptance
 * audit's (Q): each by number.
 */
const rank = (id: string) => {
  const { family = "", n = "0", suffix = "" } = ID.exec(id)?.groups ?? {};

  return ["PDLAIFBHNZMQ".indexOf(family), Number(n), suffix] as const;
};

const byRank = (a: Control, b: Control) => {
  const [fa, na, sa] = rank(a.id);
  const [fb, nb, sb] = rank(b.id);

  return fa - fb || na - nb || sa.localeCompare(sb) || a.id.localeCompare(b.id);
};

/** `--changed [<ref>]`: the ref, when the flag is given. */
const changedSince = process.argv.includes("--changed")
  ? (() => {
      const next = argument("--changed");

      return next === undefined || next.startsWith("--") ? defaultRef() : next;
    })()
  : undefined;

/**
 * Whether `control` could turn out differently after the changes in `changed`: its mutated file changed (the mutation
 * may no longer apply), or a guarding test file did, or a test helper one imports (not the sources: nearly every guard
 * reaches all of them, and a source change the guards cannot see is the full run's to find).
 */
const touched = (control: Control, changed: ReadonlySet<string>) =>
  control.edits.some((edit) => changed.has(edit.file)) ||
  (control.compile !== undefined &&
    [control.compile.positive, control.compile.negative].some((entry) =>
      [...reachedFrom(entry)].some((file) => changed.has(file))
    )) ||
  control.guards.some((guard) =>
    [...reachedFrom(guard.file)].some(
      (file) => file.startsWith("test/") && changed.has(file)
    )
  );

const chosen = (() => {
  const all = controls.filter(
    (c) =>
      (only === undefined || only.includes(c.id)) &&
      (tier === undefined || tier === c.tier)
  );

  if (changedSince === undefined) {
    return all;
  }

  const changed = changedFiles(changedSince);
  const fallback = controlsFallback(changed);

  if (fallback !== undefined) {
    process.stderr.write(
      `--changed ${changedSince}: running all ${all.length} selected controls (${fallback})\n`
    );

    return all;
  }

  const [run, skipped] = [
    all.filter((c) => touched(c, changed)),
    all.filter((c) => !touched(c, changed)),
  ];

  process.stderr.write(
    `--changed ${changedSince}: running ${run.length}, skipping ${skipped.length}${skipped.length > 0 ? `: ${skipped.map((c) => c.id).join(", ")}` : ""}\n`
  );

  return run;
})();

const selected = chosen.toSorted(byRank);

// ---------- the throwaway copy ----------

/** A copy of the package under `scratch/<name>`, laid out as in the repository so relative paths resolve. */
const dirLinkType = process.platform === "win32" ? "junction" : "dir";

const copyPackage = (scratch: string, name: string) => {
  const root = path.join(scratch, name);
  const pkg = path.join(root, "packages", "opencode-directorate");

  mkdirSync(pkg, { recursive: true });

  // Copy what guards read, but none of the runner or catalog.
  const controlsDir = path.join(packageRoot, "test", "controls");
  const fixtures = path.join(packageRoot, fixturesDir);

  for (const entry of readdirSync(packageRoot)) {
    // Hot-overlap stages a released source tree here and removes it independently.
    if (
      entry !== "node_modules" &&
      !entry.startsWith(".directorate-revision-")
    ) {
      cpSync(path.join(packageRoot, entry), path.join(pkg, entry), {
        filter: (source) => {
          if (!source.startsWith(`${controlsDir}${path.sep}`)) {
            return true;
          }

          return (
            source === fixtures || source.startsWith(`${fixtures}${path.sep}`)
          );
        },
        recursive: true,
      });
    }
  }

  if (selected.some((control) => control.compile !== undefined)) {
    cpSync(path.join(repoRoot, baseConfig), path.join(root, baseConfig));
  }

  symlinkSync(
    path.join(packageRoot, "node_modules"),
    path.join(pkg, "node_modules"),
    dirLinkType
  );
  symlinkSync(
    path.join(repoRoot, "node_modules"),
    path.join(root, "node_modules"),
    dirLinkType
  );

  return pkg;
};

const occurrences = (text: string, find: string | RegExp) =>
  Predicate.isRegExp(find)
    ? [
        ...text.matchAll(
          new RegExp(
            find.source,
            find.flags.includes("g") ? find.flags : `${find.flags}g`
          )
        ),
      ].length
    : text.split(find).length - 1;

/** Hard-links every file under `from` into `to`, recreating the directories (and leaving out `node_modules`). */
const linkTree = (from: string, to: string) => {
  mkdirSync(to, { recursive: true });

  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.name !== "node_modules") {
      const source = path.join(from, entry.name);
      const target = path.join(to, entry.name);

      if (entry.isDirectory()) {
        linkTree(source, target);
      } else {
        linkSync(source, target);
      }
    }
  }
};

/**
 * A control's copy, laid out as `copyPackage` lays one out, its files hard links to the pristine copy's: a hard link
 * resolves `../src/...` from its own path (a symlink would resolve from the pristine copy's), and `mutate` replaces a
 * file it edits rather than writing through the link.
 */
const overlay = (scratch: string, pristine: string, name: string) => {
  const root = path.join(scratch, name);
  const pkg = path.join(root, "packages", "opencode-directorate");

  linkTree(pristine, pkg);
  const base = path.resolve(pristine, "../..", baseConfig);

  if (existsSync(base)) {
    linkSync(base, path.join(root, baseConfig));
  }

  symlinkSync(
    path.join(packageRoot, "node_modules"),
    path.join(pkg, "node_modules"),
    dirLinkType
  );
  symlinkSync(
    path.join(repoRoot, "node_modules"),
    path.join(root, "node_modules"),
    dirLinkType
  );

  return pkg;
};

const isFile = (file: string) =>
  statSync(file, { throwIfNoEntry: false })?.isFile();

/** Plan sequential edits without writing, including multiple edits in the same file. */
const planEdits = (control: Control, pkg: string) => {
  const edits = new Map<string, string>();

  if (control.edits.length === 0 && control.compile === undefined) {
    return {
      issue: `mutation no longer applies: ${control.id} (no edits are pinned)`,
    };
  }

  for (const edit of control.edits) {
    const file = path.join(pkg, edit.file);

    if (!(isFile(file) === true)) {
      return {
        issue: `mutation no longer applies: ${control.id} ${edit.file} (file missing)`,
      };
    }

    const text = edits.get(file) ?? readFileSync(file, "utf-8");
    const found = occurrences(text, edit.find);

    if (found !== 1) {
      return {
        issue: `mutation no longer applies: ${control.id} ${edit.file} (matched ${found} times, expected once)`,
      };
    }

    edits.set(file, text.replace(edit.find, edit.replace));
  }

  return { edits };
};

const mutate = (control: Control, pkg: string): string | undefined => {
  const { edits, issue } = planEdits(control, pkg);

  if (edits === undefined) {
    return issue;
  }

  for (const [file, text] of edits) {
    // A new file, not a write through the pristine copy's hard link.
    rmSync(file);
    writeFileSync(file, text);
  }

  return undefined;
};

const compilePinIssue = ({
  positive,
  negative,
  code,
  operation,
}: CompileGuard): string | undefined => {
  for (const file of [positive, negative]) {
    if (
      path.posix.normalize(file) !== file ||
      !file.startsWith(`${fixturesDir}/`) ||
      !file.endsWith(".ts.txt") ||
      !(isFile(path.join(packageRoot, file)) === true)
    ) {
      return `invalid compile fixture: ${file} (expected a .ts.txt twin in ${fixturesDir})`;
    }
  }

  if (positive === negative) {
    return "compile fixtures must name distinct twins";
  }

  if (!Number.isSafeInteger(code) || code < 1) {
    return `invalid compile diagnostic code: ${code}`;
  }

  const source = readFileSync(path.join(packageRoot, negative), "utf-8");
  const found = operation.trim() === "" ? 0 : occurrences(source, operation);

  if (found !== 1) {
    return `invalid compile operation: ${negative} "${operation}" (matched ${found} times, expected once)`;
  }

  return undefined;
};

const runtimeGuardIssue = (
  { guards, id }: Control,
  pkg: string
): string | undefined => {
  if (guards.length === 0) {
    return `no guarding test is named: ${id}`;
  }

  for (const { assertionId, caseId, failure, file, title } of guards) {
    if (
      path.posix.normalize(file) !== file ||
      !file.startsWith("test/") ||
      !(isFile(path.join(pkg, file)) === true)
    ) {
      return `missing guard file: ${id} ${file}`;
    }

    if (!title?.trim()) {
      return `missing guard title: ${id} ${file}`;
    }

    if (caseId !== undefined || assertionId !== undefined) {
      if (
        !stableId.test(caseId ?? "") ||
        !stableId.test(assertionId ?? "") ||
        failure !== undefined
      ) {
        return `invalid stable case/assertion pin: ${id} ${file} "${title}"`;
      }
    } else if (!failure?.trim()) {
      return `missing expected failure: ${id} ${file} "${title}"`;
    }
  }

  return undefined;
};

const pinIssue = (control: Control) => {
  if (control.compile !== undefined) {
    const issue = compilePinIssue(control.compile);

    return issue === undefined ? undefined : `${control.id}: ${issue}`;
  }

  const { issue } = planEdits(control, packageRoot);

  return issue ?? runtimeGuardIssue(control, packageRoot);
};

// ---------- running the guards ----------

const escapeRegExp = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

interface RunOutcome {
  readonly code: number | null;
  readonly problem: string | undefined;
  readonly timedOut: boolean;
  readonly tests: readonly Reported[];
  readonly output: string;
  readonly teardownAssertions: ReadonlyMap<string, string>;
}

interface ChildOutcome {
  readonly code: number | null;
  readonly problem: string | undefined;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

const spawnerLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer))
);

/** Run a guard or compiler with Effect-managed child process lifetime and timeout. */
const spawnChecked = (
  pkg: string,
  args: readonly string[],
  timeoutMs: number,
  env: Readonly<Record<string, string>>,
  captureStderr?: (chunk: string) => void
): Effect.Effect<ChildOutcome> =>
  Effect.gen(function* runChild() {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;

    const root = yield* fs.makeTempDirectoryScoped({
      directory: paths.join(pkg, "..", ".."),
      prefix: "guard-env-",
    });

    const childEnv = isolatedTestEnv(root, {
      overrides: { AGENT: "0", ...env },
    });

    yield* fs.makeDirectory(childEnv.HOME);

    const child = yield* ChildProcess.make(process.execPath, args, {
      cwd: pkg,
      env: childEnv,
      extendEnv: false,
      forceKillAfter: "1 second",
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    });

    const [code, stdout, stderr] = yield* Effect.all(
      [
        child.exitCode,
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(
          Stream.decodeText(),
          Stream.tap((chunk) => Effect.sync(() => captureStderr?.(chunk))),
          Stream.mkString
        ),
      ],
      { concurrency: 3 }
    );

    return { code, problem: undefined, stderr, stdout, timedOut: false };
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.match({
      onFailure: (failure): ChildOutcome => ({
        code: null,
        problem: String(failure),
        stderr: "",
        stdout: "",
        timedOut: false,
      }),
      onSuccess: Option.getOrElse((): ChildOutcome => ({
        code: null,
        problem: undefined,
        stderr: "",
        stdout: "",
        timedOut: true,
      })),
    }),
    Effect.provide(spawnerLayer)
  );

const childSlots = Semaphore.makeUnsafe(jobs);

// Charge each launch, not each control: one control can run several files alongside the baseline.
const runChecked = (...args: Parameters<typeof spawnChecked>) =>
  spawnChecked(...args).pipe((program) => childSlots.withPermit(program));

const matchesTitle = (guard: Guard, title: string) =>
  guard.caseId === undefined
    ? guard.title === title
    : guard.caseId === caseIdOf(title);

const titlePattern = (guard: Guard) =>
  guard.caseId === undefined
    ? escapeRegExp(guard.title)
    : String.raw`(?:[\s\S]* )?\[case:${escapeRegExp(guard.caseId)}\] [\s\S]*`;

const runGuards = (
  pkg: string,
  file: string,
  guards: readonly Guard[],
  timeoutMs: number,
  env: Readonly<Record<string, string>>
) =>
  Effect.gen(function* runGuardTests() {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const reports = paths.join(pkg, "..", "..", "reports");
    yield* fs.makeDirectory(reports, { recursive: true });

    const reportDir = yield* fs.makeTempDirectoryScoped({
      directory: reports,
      prefix: "guard-",
    });

    const reportFile = paths.join(reportDir, "junit.xml");

    const pattern = `^(?:${guards.map(titlePattern).join("|")})$`;
    const observedStderr: string[] = [];

    const { code, problem, stderr, stdout, timedOut } = yield* runChecked(
      pkg,
      [
        "test",
        "--only-failures",
        "--reporter=junit",
        `--reporter-outfile=${reportFile}`,
        "--timeout",
        String(TEST_TIMEOUT_MS),
        "-t",
        pattern,
        `./${file}`,
      ],
      timeoutMs,
      env,
      (chunk) => {
        observedStderr.push(chunk);
      }
    );

    const junit = (yield* fs.exists(reportFile))
      ? yield* fs.readFileString(reportFile)
      : undefined;

    const capturedStderr = timedOut ? observedStderr.join("") : stderr;

    const { complete, tests, unexpectedStderr, unexpectedStdout } =
      parseBunReport({
        junit,
        selected: (title) => guards.some((guard) => matchesTitle(guard, title)),
        stderr: capturedStderr,
        stdout,
      });

    return {
      code,
      output: `${stdout}\n${capturedStderr}`,
      problem:
        problem ??
        (unexpectedStderr === undefined
          ? undefined
          : `unexpected stderr: ${unexpectedStderr.trimStart().slice(0, 400)}`) ??
        (unexpectedStdout === undefined
          ? undefined
          : `unexpected stdout: ${unexpectedStdout.slice(0, 400)}`) ??
        (complete || timedOut
          ? undefined
          : `reporter did not finish${stderr === "" ? "" : `: ${stderr.slice(0, 400)}`}`),
      tests,
      teardownAssertions: timedOut
        ? assertionsBeforeTeardown(capturedStderr)
        : new Map(),
      timedOut,
    } satisfies RunOutcome;
  }).pipe(Effect.scoped);

const compile = Effect.fnUntraced(function* compileFixture(
  pkg: string,
  fixture: string,
  control: Control
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const file = fixture.slice(0, -".txt".length);
  const project = "tsconfig.control.json";

  yield* fs.writeFile(
    paths.join(pkg, file),
    yield* fs.readFile(paths.join(pkg, fixture)),
    {
      flag: "wx",
    }
  );
  yield* fs.writeFileString(
    paths.join(pkg, project),
    JSON.stringify({ extends: "./tsconfig.json", files: [file], include: [] }),
    { flag: "wx" }
  );

  const bin = Bun.fileURLToPath(
    new URL("bin/tsrs", import.meta.resolve("tsrs/package.json"))
  );

  const timeout = control.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const { code, problem, stderr, stdout, timedOut } = yield* runChecked(
    pkg,
    [bin, "--project", project, "--noEmit", "--pretty", "false"],
    timeout,
    control.env ?? {}
  );

  if (verbose) {
    process.stderr.write(`--- ${control.id} ${file}\n${stdout}${stderr}`);
  }

  const issue =
    problem ??
    (timedOut ? `tsrs ran past ${timeout / 1000} s` : undefined) ??
    (stderr === "" ? undefined : `unexpected stderr: ${stderr.slice(0, 400)}`);

  return { code, file, issue, stdout };
});

const exactDiagnostic = (
  pkg: string,
  file: string,
  { code, operation }: CompileGuard,
  stdout: string
) => {
  const location = new RegExp(
    String.raw`^${escapeRegExp(file)}\((?<line>\d+),(?<column>\d+)\): error TS${code}: [^\r\n]+(?:\r?\n[ \t]+[^\r\n]+)*\r?\n$`,
    "u"
  ).exec(stdout)?.groups;

  if (location === undefined) {
    return false;
  }

  const source = readFileSync(path.join(pkg, file), "utf-8");
  const start = source.indexOf(operation);
  const line = Number(location["line"]);
  const column = Number(location["column"]);
  const rows = source.split("\n");
  const row = rows[line - 1];

  const offset =
    rows.slice(0, line - 1).reduce((size, text) => size + text.length + 1, 0) +
    column -
    1;

  return (
    start !== -1 &&
    row !== undefined &&
    column >= 1 &&
    column <= row.length &&
    offset >= start &&
    offset < start + operation.length
  );
};

// Keep overlay creation bounded too, but never acquire a child slot around a whole control.
const runControls = <A, E, R>(
  work: (control: Control) => Effect.Effect<A, E, R>
) => Effect.forEach(selected, work, { concurrency: jobs });

// ---------- controls and the baseline ----------

type Outcome =
  | "caught"
  | "NOT CAUGHT"
  | "mutation no longer applies"
  | "harness failure";

interface Result {
  readonly control: Control;
  readonly outcome: Outcome;
  readonly detail: string;
  readonly replay: string | undefined;
  readonly seconds: number;
  readonly baselineFailure?: { file: string; title: string; detail: string };
}

interface Evidence extends Pick<Guard, "file" | "title"> {
  readonly caseId: string | undefined;
  readonly status: Reported["status"] | "missing" | "duplicate";
  readonly detail: string;
  readonly replay?: string | undefined;
}

/** Guards grouped by test file. */
const byFile = (guards: readonly Guard[]) => {
  const files = new Map<string, Guard[]>();

  for (const guard of guards) {
    const filesItems = files.get(guard.file) ?? [];
    files.set(guard.file, [...filesItems, guard]);
  }

  return [...files];
};

const matchesGuard = (guard: Guard, test: Reported) =>
  guard.file === test.file && matchesTitle(guard, test.title);

const matchesFailure = (guard: Guard, test: Reported) =>
  guard.assertionId === undefined
    ? test.failure?.includes(guard.failure)
    : test.assertionId === guard.assertionId;

/** One result per exact named guard, plus any process-level issue that invalidates them. */
const judge = (
  guards: readonly Guard[],
  run: RunOutcome,
  timeoutMs: number
) => {
  const unexpected = run.tests.find(
    (test) => !guards.some((guard) => matchesGuard(guard, test))
  );

  const expectedCode = run.tests.some(
    ({ status }) => status !== "passed" && status !== "skipped"
  )
    ? 1
    : 0;

  const issue =
    run.problem ??
    (unexpected &&
      `unexpected test "${unexpected.title}" (${unexpected.file ?? "no source file"}): ${unexpected.detail}`) ??
    (!run.timedOut && run.code !== expectedCode
      ? `exit ${run.code}, expected ${expectedCode}: ${run.output.slice(-400)}`
      : undefined);

  const evidence = guards.map((guard): Evidence => {
    const registration = {
      caseId: guard.caseId,
      file: guard.file,
      title: guard.title,
    };

    const matching = run.tests.filter((test) => matchesGuard(guard, test));
    const [test] = matching;

    if (matching.length > 1) {
      return {
        ...registration,
        detail:
          guard.caseId === undefined
            ? `${matching.length} results for this title`
            : `${matching.length} results for [case:${guard.caseId}]`,
        status: "duplicate",
      };
    }

    if (test !== undefined) {
      if (test.status === "failed" && !(matchesFailure(guard, test) === true)) {
        const expected =
          guard.assertionId === undefined
            ? `failure containing ${JSON.stringify(guard.failure)}`
            : `assertion [assert:${guard.assertionId}]`;

        return {
          ...test,
          ...registration,
          detail: `expected ${expected}; got ${test.detail}`,
          status: "invalid",
        };
      }

      return { ...test, ...registration };
    }

    if (run.timedOut) {
      return {
        ...registration,
        detail: `no result within ${timeoutMs / 1000} s`,
        status: "timeout",
      };
    }

    return {
      ...registration,
      detail: `no result: ${run.output.slice(-400)}`,
      status: "missing",
    };
  });

  const hungAfterAssertion =
    run.timedOut &&
    guards.some(
      (guard) =>
        (guard.caseId !== undefined &&
          run.teardownAssertions.get(guard.caseId) === guard.assertionId) ||
        run.tests.some(
          (test) =>
            test.status === "failed" &&
            matchesGuard(guard, test) &&
            matchesFailure(guard, test) === true
        )
    );

  return { evidence, hung: run.timedOut, hungAfterAssertion, issue };
};

const makeResult =
  (control: Control, started: number) =>
  (outcome: Outcome, detail: string, replay?: string): Result => ({
    control,
    detail,
    outcome,
    replay,
    seconds: Math.round((Date.now() - started) / 100) / 10,
  });

const runCompileControl = Effect.fnUntraced(function* compileControlRun(
  control: Control,
  guard: CompileGuard,
  scratch: string,
  pristine: string
) {
  const result = makeResult(control, Date.now());
  const invalidPin = compilePinIssue(guard);

  if (invalidPin !== undefined) {
    return result("harness failure", invalidPin);
  }

  const positive = yield* compile(
    overlay(scratch, pristine, `${control.id}-positive`),
    guard.positive,
    control
  );

  if (
    positive.issue !== undefined ||
    positive.code !== 0 ||
    positive.stdout !== ""
  ) {
    const detail =
      positive.issue ??
      `tsrs exited ${positive.code}: ${positive.stdout.trim()}`;

    return {
      ...result(
        "harness failure",
        `positive twin did not compile cleanly: ${detail}`
      ),
      baselineFailure: {
        detail,
        file: guard.positive,
        title: "Positive compile twin",
      },
    };
  }

  const mutant = overlay(scratch, pristine, control.id);
  const negative = yield* compile(mutant, guard.negative, control);

  if (negative.issue !== undefined) {
    return result("harness failure", negative.issue);
  }

  const expected = `TS${guard.code} at ${negative.file}: "${guard.operation}"`;

  if (negative.code === 0 && negative.stdout === "") {
    return result("NOT CAUGHT", `negative twin compiled; expected ${expected}`);
  }

  return negative.code === 2 &&
    exactDiagnostic(mutant, negative.file, guard, negative.stdout)
    ? result("caught", expected)
    : result(
        "harness failure",
        `expected only ${expected}; tsrs exited ${negative.code}: ${negative.stdout.trim()}`
      );
});

const runControl = Effect.fnUntraced(function* controlRun(
  control: Control,
  scratch: string,
  pristine: string
) {
  if (control.compile !== undefined) {
    return yield* runCompileControl(
      control,
      control.compile,
      scratch,
      pristine
    );
  }

  const result = makeResult(control, Date.now());
  const guardIssue = runtimeGuardIssue(control, pristine);

  if (guardIssue !== undefined) {
    return result("harness failure", guardIssue);
  }

  const timeoutMs = control.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pkg = overlay(scratch, pristine, control.id);
  const misfit = mutate(control, pkg);

  if (misfit !== undefined) {
    return result("mutation no longer applies", misfit);
  }

  const judged = yield* Effect.forEach(
    byFile(control.guards),
    Effect.fnUntraced(function* judgeMutantFile([file, guards]) {
      const run = yield* runGuards(
        pkg,
        file,
        guards,
        timeoutMs,
        control.env ?? {}
      );

      if (verbose) {
        process.stderr.write(`--- ${control.id} ${file}\n${run.output}\n`);
      }

      return { file, ...judge(guards, run, timeoutMs) };
    }),
    { concurrency: "unbounded" }
  );

  const evidence = judged.flatMap((j) => j.evidence);

  const issues = judged.flatMap(({ file, issue }) =>
    issue === undefined ? [] : [`${file}: ${issue}`]
  );

  const invalid = evidence.filter(
    ({ status }) =>
      status === "skipped" ||
      status === "missing" ||
      status === "duplicate" ||
      status === "invalid"
  );

  if (issues.length > 0 || invalid.length > 0) {
    return result(
      "harness failure",
      [
        ...issues,
        ...invalid.map(
          ({ detail, file, title, status }) =>
            `${file}: "${title}" ${status}: ${detail}`
        ),
      ].join("; ")
    );
  }

  const hung = judged.filter((j) => j.hung).map((j) => j.file);

  const stuckTeardown = judged
    .filter((j) => j.hungAfterAssertion)
    .map((j) => j.file);

  const timedOut = evidence.some(({ status }) => status === "timeout");
  const watchdogs = evidence.filter(({ status }) => status === "watchdog");

  if (stuckTeardown.length > 0) {
    return result(
      "harness failure",
      `${stuckTeardown.join(", ")} matched the assertion but teardown ran past ${timeoutMs / 1000} s`
    );
  }

  if (hung.length > 0) {
    return result(
      "harness failure",
      `${hung.join(", ")} ran past ${timeoutMs / 1000} s`
    );
  }

  if (watchdogs.length > 0) {
    return result(
      "harness failure",
      watchdogs.map(({ title, detail }) => `"${title}": ${detail}`).join("; ")
    );
  }

  if (timedOut) {
    return result("harness failure", "guard timed out instead of failing");
  }

  const passes = evidence.filter(({ status }) => status === "passed");

  if (passes.length > 0) {
    return result(
      "NOT CAUGHT",
      `still passes: ${passes.map(({ file, title }) => `${file}: "${title}"`).join("; ")}`
    );
  }

  return result(
    "caught",
    evidence[0]?.detail ?? "",
    evidence.find(({ replay }) => replay !== undefined)?.replay
  );
});

interface BaselineFile {
  readonly file: string;
  readonly guards: Guard[];
  readonly idsByRegistration: Map<string, string[]>;
  readonly env: Readonly<Record<string, string>>;
}

const registrationKey = (caseId: string | undefined, title: string) =>
  caseId === undefined ? `title:${title}` : `case:${caseId}`;

/** Runs every selected guard on one unmutated copy: each must pass. */
const runBaseline = Effect.fnUntraced(function* baselineRun(
  selection: readonly Control[],
  pristine: string
) {
  const pkg = pristine;

  const files = new Map<string, BaselineFile>();

  for (const c of selection) {
    if (c.compile !== undefined || runtimeGuardIssue(c, pkg) !== undefined) {
      // Invalid pins are reported separately, not passed to Bun's name filter.
      continue;
    }

    for (const guard of c.guards) {
      const env = c.env ?? {};
      const key = `${guard.file}\u0000${JSON.stringify(Object.entries(env).toSorted(([a], [b]) => a.localeCompare(b)))}`;

      const entry: BaselineFile = files.get(key) ?? {
        env,
        file: guard.file,
        guards: [],
        idsByRegistration: new Map(),
      };

      const registration = registrationKey(guard.caseId, guard.title);
      const controlIds = entry.idsByRegistration.get(registration);

      if (controlIds === undefined) {
        entry.guards.push(guard);
        entry.idsByRegistration.set(registration, [c.id]);
      } else {
        controlIds.push(c.id);
      }

      files.set(key, entry);
    }
  }

  const failures = yield* Effect.forEach(
    files.values(),
    Effect.fnUntraced(function* judgeBaselineFile({
      env,
      file,
      guards,
      idsByRegistration,
    }) {
      const run = yield* runGuards(pkg, file, guards, DEFAULT_TIMEOUT_MS, env);
      const { evidence, hung, issue } = judge(guards, run, DEFAULT_TIMEOUT_MS);

      const processFailure =
        issue ?? (hung ? `ran past ${DEFAULT_TIMEOUT_MS / 1000} s` : undefined);

      const processFailureItems =
        processFailure === undefined
          ? []
          : [
              {
                controlIds: [...idsByRegistration.values()].flat(),
                detail: processFailure,
                file,
                title: "Test process",
              },
            ];

      return [
        ...processFailureItems,
        ...evidence
          .filter(({ status }) => status !== "passed")
          .map((guard) => ({
            ...guard,
            controlIds:
              idsByRegistration.get(
                registrationKey(guard.caseId, guard.title)
              ) ?? [],
            detail: `${guard.status}: ${guard.detail}`,
          })),
      ];
    }),
    { concurrency: "unbounded" }
  );

  return failures.flat();
});

// ---------- the report ----------

/** A table cell: one line, its pipes escaped, and each run's own ids (activation epochs, seal ids) named generically. */
const cell = (text: string) =>
  text
    .replaceAll(
      /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/gu,
      "<uuid>"
    )
    .replaceAll(/directorate-\d{14}-[\da-f]{6}/gu, "directorate-<id>")
    .replaceAll("|", String.raw`\|`)
    .replaceAll("\n", " ");

const mutatedFiles = (c: Control) =>
  c.compile === undefined
    ? [...new Set(c.edits.map((edit) => `\`${edit.file}\``))].join(", ")
    : `\`${c.compile.negative}\``;

const guardList = (c: Control) =>
  c.compile === undefined
    ? c.guards
        .map(({ assertionId, caseId, file, title }) =>
          caseId === undefined
            ? `\`${file}\`: "${cell(title)}"`
            : `\`${file}\`: "${cell(title)}" \`[case:${caseId}]\` \`[assert:${assertionId}]\``
        )
        .join("<br>")
    : `\`${c.compile.positive}\`: clean<br>\`${c.compile.negative}\`: TS${c.compile.code} at "${cell(c.compile.operation)}"`;

const table = (results: readonly Result[]) => [
  "| Control | Tier | Safety rule | Mutation | Guarding test | Outcome | First failure | Replay token |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ...results.map(
    (r) =>
      `| ${r.control.id} | ${r.control.tier} | ${cell(r.control.rule)} | ${mutatedFiles(r.control)}: ${cell(r.control.mutation)} | ${guardList(r.control)} | **${r.outcome}** | ${cell(r.detail)} | ${r.replay !== undefined && r.replay !== "" ? `\`${cell(r.replay)}\`` : ""} |`
  ),
];

type Baseline = readonly { file: string; title: string; detail: string }[];

const tierSummary = (selection: readonly Control[]) => {
  const contracts = selection.filter(
    (control) => control.tier === "contract"
  ).length;

  return `Tiers: ${contracts} contract, ${selection.length - contracts} regression.`;
};

const report = (results: readonly Result[], baseline: Baseline) => {
  const enforced = results.filter((r) => r.control.knownGap === undefined);
  const gaps = results.filter((r) => r.control.knownGap !== undefined);

  const noted = results.filter(
    (r) => r.control.note !== undefined && r.control.note !== ""
  );

  const noGaps = results.every((r) => r.outcome === "caught")
    ? "None: every control is caught by an existing test."
    : "None declared.";

  const ciItems = ci
    ? [
        "Strict CI: known gaps, skips, and timeouts cannot satisfy the gate.",
        "",
      ]
    : [];

  const gapsItems =
    gaps.length === 0
      ? []
      : [
          ...table(gaps),
          "",
          ...gaps.map((r) => `- **${r.control.id}**: ${r.control.knownGap}`),
          "",
        ];

  const notedItems =
    noted.length === 0
      ? []
      : [
          "## Notes",
          "",
          ...noted.map((r) => `- **${r.control.id}**: ${r.control.note}`),
          "",
        ];

  return [
    "# Negative controls",
    "",
    // One line per paragraph, as the formatter keeps Markdown.
    "Generated by `bun test/controls/run.ts` (`bun run controls`); do not edit by hand. Each control applies one mutation to a throwaway copy and runs its named guards. Each guard must produce its declared failure and pass on the unmutated baseline. A mutation must match exactly once; a stale edit fails as `mutation no longer applies`.",
    "",
    tierSummary(results.map(({ control }) => control)),
    "",
    ...ciItems,
    baseline.length === 0
      ? "Baseline: every guarding test passes unmutated."
      : `Baseline: **${baseline.length} failure(s) unmutated**: ${baseline.map((b) => `\`${b.file}\`: "${cell(b.title)}" (${cell(b.detail)})`).join("; ")}`,
    "",
    ...table(enforced),
    "",
    "## Known gaps",
    "",
    gaps.length === 0
      ? noGaps
      : "These controls were recorded as lacking a guard that catches the mutation. Strict CI rejects every declared gap.",
    "",
    ...gapsItems,
    ...notedItems,
  ].join("\n");
};

const failed = (r: Result) =>
  ci
    ? r.control.knownGap !== undefined || r.outcome !== "caught"
    : r.outcome === "mutation no longer applies" ||
      r.outcome === "harness failure" ||
      (!(r.control.knownGap !== undefined && r.control.knownGap !== "") &&
        r.outcome === "NOT CAUGHT");

// ---------- main ----------

const started = Date.now();

const checkApplies = Effect.fnUntraced(function* checkPins(scratch: string) {
  const failures = new Set<string>();

  const runnable = selected.filter((control) => {
    const issue = pinIssue(control);

    if (issue === undefined) {
      return true;
    }

    failures.add(control.id);
    process.stderr.write(`${issue}\n`);

    return false;
  });

  if (runnable.length > 0) {
    const pristine = copyPackage(scratch, "pristine");

    const [baseline, compiled] = yield* Effect.all(
      [
        runBaseline(runnable, pristine),
        Effect.forEach(
          runnable.flatMap((control) =>
            control.compile === undefined
              ? []
              : [{ control, guard: control.compile }]
          ),
          ({ control, guard }) =>
            runCompileControl(control, guard, scratch, pristine),
          { concurrency: jobs }
        ),
      ],
      { concurrency: "unbounded" }
    );

    for (const { control, detail, outcome } of compiled) {
      if (outcome !== "caught") {
        failures.add(control.id);
        process.stderr.write(`${control.id}: ${detail}\n`);
      }
    }

    for (const { controlIds, detail, file, title } of baseline) {
      for (const id of controlIds) {
        failures.add(id);
      }

      process.stderr.write(
        `${[...new Set(controlIds)].join(", ")} ${file}: "${title}" ${detail}\n`
      );
    }
  }

  process.stdout.write(
    `${selected.length} controls checked, ${failures.size} failing\n${tierSummary(selected)}\n`
  );

  return failures.size === 0 ? 0 : 1;
});

const main = Effect.fnUntraced(function* runSuite(scratch: string) {
  if (applies) {
    return yield* checkApplies(scratch);
  }

  // The one full copy; each mutant links its files.
  const pristine = copyPackage(scratch, "pristine");

  const [runtimeBaseline, results] = yield* Effect.all(
    [
      runBaseline(selected, pristine),
      runControls(
        Effect.fnUntraced(function* reportControl(c) {
          const r = yield* runControl(c, scratch, pristine);
          process.stderr.write(`${c.id}: ${r.outcome} (${r.seconds} s)\n`);

          return r;
        })
      ),
    ],
    { concurrency: "unbounded" }
  );

  const baseline = [
    ...runtimeBaseline,
    ...results.flatMap(({ baselineFailure }) =>
      baselineFailure === undefined ? [] : [baselineFailure]
    ),
  ];

  const text = report(results, baseline);

  for (const r of results) {
    if (
      r.control.knownGap !== undefined &&
      r.control.knownGap !== "" &&
      r.outcome.startsWith("caught")
    ) {
      process.stderr.write(
        `notice: known gap ${r.control.id} is now caught: move it out of the known gaps\n`
      );
    }
  }

  const bad = results.filter(failed);
  const baselineRed = baseline.length > 0;

  const slowest = results
    .toSorted((a, b) => b.seconds - a.seconds)
    .slice(0, 5)
    .map((r) => `${r.control.id} ${r.seconds} s`);

  const timings = `slowest: ${slowest.join(", ")}`;
  const summary = `${results.length} controls, ${bad.length} failing, baseline ${baselineRed ? "red" : "green"}, ${Math.round((Date.now() - started) / 1000)} s`;
  process.stdout.write(ci ? `${text}\n${summary}\n\n${timings}\n` : text);
  process.stderr.write(`\n${timings}\n${summary}\n`);

  return bad.length > 0 || baselineRed ? 1 : 0;
});

const program = Effect.gen(function* runWithScratch() {
  const fs = yield* FileSystem.FileSystem;

  return yield* Effect.acquireUseRelease(
    fs.makeTempDirectory({ prefix: "directorate-controls-" }),
    (scratch) => fs.realPath(scratch).pipe(Effect.flatMap(main)),
    (scratch) =>
      keep ? Effect.void : fs.remove(scratch, { force: true, recursive: true })
  );
}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)));

const abort = new AbortController();
let signalExit: number | undefined;

const interrupt = (signal: NodeJS.Signals) => {
  signalExit ??= signal === "SIGINT" ? 130 : 143;
  abort.abort();
};

process.on("SIGINT", interrupt);

process.on("SIGTERM", interrupt);

try {
  await runAsync([process.execPath, "tools/process-safety.ts"], {
    cwd: repoRoot,
    timeout: 15_000,
  });

  // Interrupt the runner so scoped child processes close before scratch is removed.
  const exit = await Effect.runPromiseExit(program, { signal: abort.signal });

  if (Exit.isSuccess(exit)) {
    process.exitCode = signalExit ?? exit.value;
  } else if (signalExit !== undefined && Cause.hasInterruptsOnly(exit.cause)) {
    process.exitCode = signalExit;
  } else {
    throw Cause.squash(exit.cause);
  }
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
