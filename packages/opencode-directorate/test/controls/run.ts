// Negative controls: each re-introduces one defect into a throwaway copy of the package and requires the tests that
// guard the rule to fail; once per run, those tests must pass on an unmutated copy. `node test/controls/run.ts`
// (`bun run controls`) runs them all and writes RESULTS.md; `--ci` runs all in strict mode without writing RESULTS.md.
// `--only <id>[,<id>…]` runs some, `--changed [<ref>]` runs
// those whose mutated file or guarding test (or a test helper it imports) changed since `ref` (by default the
// merge-base with v0.2.0-development), `--jobs <n>` bounds the parallelism, `--verbose` prints each mutated run's
// output, `--keep` leaves the throwaway copies in place, and `--survey <file>[,<file>…]` runs whole test files under
// each selected mutation and lists what fails. `--applies` checks exact mutation matches and fixture paths without
// copying the package or running guards. Exits non-zero when a control is not caught, is caught only by a test
// timing out, runs past its time limit, a mutation no longer applies, or the baseline fails.
import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Option,
  Schema,
  Semaphore,
} from "effect";

import {
  changedFiles,
  defaultRef,
  reachedFrom,
  TEST_TIMEOUT_MS,
} from "../changed.ts";
import { controls } from "./catalog.ts";
import type { CompileGuard, Control, Guard } from "./control.ts";
import { reportComplete, ReportLineSchema } from "./reporter.ts";
import type { Reported } from "./reporter.ts";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const repoRoot = path.resolve(packageRoot, "../..");
const resultsFile = fileURLToPath(new URL("RESULTS.md", import.meta.url));
const reporter = fileURLToPath(new URL("reporter.ts", import.meta.url));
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

const only = list("--only");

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
  ["--only", "--changed", "--survey", "--applies"].some((flag) =>
    process.argv.includes(flag)
  )
) {
  process.stderr.write(
    "--ci requires a full run; omit --only, --changed, --survey, and --applies\n"
  );
  process.exit(2);
}

const keep = process.argv.includes("--keep");

const verbose = process.argv.includes("--verbose");

/** Test files to run whole under each selected mutation, listing what fails: how a control's guard is found. */
const survey = list("--survey");

if (applies && survey !== undefined) {
  process.stderr.write("--applies does not run --survey\n");
  process.exit(2);
}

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
  const all = only
    ? controls.filter((c) => only.includes(c.id))
    : [...controls];

  if (changedSince === undefined) {
    return all;
  }

  const changed = changedFiles(changedSince);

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

if (survey && selected.some((control) => control.compile !== undefined)) {
  process.stderr.write("--survey requires runtime controls only\n");
  process.exit(2);
}

// ---------- the throwaway copy ----------

/** A copy of the package under `scratch/<name>`, laid out as in the repository so relative paths resolve. */
const copyPackage = (scratch: string, name: string) => {
  const root = path.join(scratch, name);
  const pkg = path.join(root, "packages", "opencode-directorate");

  mkdirSync(pkg, { recursive: true });

  // Copy what guards read, but none of the runner or catalog.
  const controlsDir = path.dirname(resultsFile);
  const fixtures = path.join(packageRoot, fixturesDir);

  for (const entry of readdirSync(packageRoot)) {
    if (entry !== "node_modules") {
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
    path.join(pkg, "node_modules")
  );
  symlinkSync(
    path.join(repoRoot, "node_modules"),
    path.join(root, "node_modules")
  );

  return pkg;
};

const occurrences = (text: string, find: string | RegExp) =>
  find instanceof RegExp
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
    path.join(pkg, "node_modules")
  );
  symlinkSync(
    path.join(repoRoot, "node_modules"),
    path.join(root, "node_modules")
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

    if (!isFile(file)) {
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

const mutate = (control: Control, pkg: string) => {
  const { edits, issue } = planEdits(control, pkg);

  if (edits === undefined) {
    return issue;
  }

  for (const [file, text] of edits) {
    // A new file, not a write through the pristine copy's hard link.
    rmSync(file);
    writeFileSync(file, text);
  }
};

const compilePinIssue = ({ positive, negative, code, line }: CompileGuard) => {
  for (const file of [positive, negative]) {
    if (
      path.posix.normalize(file) !== file ||
      !file.startsWith(`${fixturesDir}/`) ||
      !file.endsWith(".ts.txt") ||
      !isFile(path.join(packageRoot, file))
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

  const lines = readFileSync(path.join(packageRoot, negative), "utf-8")
    .trimEnd()
    .split("\n").length;

  if (!Number.isSafeInteger(line) || line < 1 || line > lines) {
    return `invalid compile diagnostic line: ${negative}:${line}`;
  }
};

const runtimeGuardIssue = ({ guards, id }: Control, pkg: string) => {
  if (guards.length === 0) {
    return `no guarding test is named: ${id}`;
  }

  for (const { file, title } of guards) {
    if (!isFile(path.join(pkg, file))) {
      return `missing guard file: ${id} ${file}`;
    }

    if (!title?.trim()) {
      return `missing guard title: ${id} ${file}`;
    }
  }
};

const pinIssue = (control: Control) => {
  if (control.compile !== undefined) {
    const issue = compilePinIssue(control.compile);

    return issue === undefined ? undefined : `${control.id}: ${issue}`;
  }

  const { issue } = planEdits(control, packageRoot);

  return issue ?? runtimeGuardIssue(control, packageRoot);
};

if (applies) {
  const failures = selected.flatMap((control) => {
    const issue = pinIssue(control);

    return issue === undefined ? [] : [`${issue}\n`];
  });

  if (failures.length > 0) {
    process.stderr.write(failures.join(""));
  }

  process.stdout.write(
    `${selected.length} controls checked, ${failures.length} failing\n`
  );
  process.exit(failures.length === 0 ? 0 : 1);
}

// ---------- running the guards ----------

const escapeRegExp = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

interface RunOutcome {
  readonly code: number | null;
  readonly problem: string | undefined;
  readonly timedOut: boolean;
  readonly tests: readonly Reported[];
  readonly output: string;
}

interface ChildOutcome {
  readonly code: number | null;
  readonly problem: string | undefined;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

const decodeLine = Schema.decodeUnknownOption(ReportLineSchema);

/** Only complete reporter records belong on stdout. In-process tests write there directly. */
const parseReport = (output: string) => {
  const lines = output === "" ? [] : output.split("\n");
  const terminated = lines.at(-1) === "";

  if (terminated) {
    lines.pop();
  }

  const complete = terminated && lines.at(-1) === reportComplete;
  const tests: Reported[] = [];
  let unexpected: string | undefined;

  for (const line of lines.slice(0, complete ? -1 : undefined)) {
    const decoded = decodeLine(line);

    if (Option.isSome(decoded)) {
      tests.push(decoded.value.reported);
    } else {
      unexpected ??= line;
    }
  }

  return { complete, tests, unexpected };
};

const abort = new AbortController();

/** Run a guard or compiler in its own process group, killed past `timeoutMs`. */
const spawnChecked = (
  pkg: string,
  args: readonly string[],
  timeoutMs: number,
  env: Readonly<Record<string, string>>
) =>
  Effect.callback<ChildOutcome>((resume) => {
    // An interrupted sibling can release a slot before cancellation reaches its next waiter.
    if (abort.signal.aborted) {
      resume(Effect.interrupt);

      return;
    }

    const home = path.join(pkg, "..", "..", "home");
    mkdirSync(home, { recursive: true });

    const child = spawn(process.execPath, args, {
      cwd: pkg,
      detached: true,
      // The tests isolate their own state roots; keep anything else they touch out of the real ones too.
      env: {
        ...process.env,
        DIRECTORATE_STATE_DIR: path.join(home, "state"),
        HOME: home,
        NODE_TEST_CONTEXT: undefined,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_STATE_HOME: path.join(home, ".local", "state"),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let problem: string | undefined;
    let running = true;
    const closed = Deferred.makeUnsafe<number | null>();

    child.once("error", (error) => {
      problem = error.message;
    });

    child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    const killGroup = () => {
      if (running && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              "code" in error &&
              error.code === "ESRCH"
            )
          ) {
            problem = String(error);
          }
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);

    child.once("close", (code, signal) => {
      running = false;
      clearTimeout(timer);
      Deferred.doneUnsafe(closed, Effect.succeed(code));

      resume(
        Effect.succeed({
          code,
          problem:
            problem ??
            (signal && !timedOut ? `terminated by ${signal}` : undefined),
          stderr,
          stdout,
          timedOut,
        })
      );
    });

    // The error event is not terminal; Node emits close after it too.
    return Effect.sync(killGroup).pipe(
      Effect.andThen(Deferred.await(closed)),
      Effect.asVoid
    );
  });

const childSlots = Semaphore.makeUnsafe(jobs);

// Charge each launch, not each control: one control can run several files alongside the baseline.
const runChecked = (...args: Parameters<typeof spawnChecked>) =>
  spawnChecked(...args).pipe(childSlots.withPermit);

/** An empty guard list runs the whole test file (survey mode). */
const runGuards = (
  pkg: string,
  file: string,
  guards: readonly Guard[],
  timeoutMs: number,
  env: Readonly<Record<string, string>>
) =>
  runChecked(
    pkg,
    [
      "--test",
      // In-process so failures keep their causes for the reporter.
      "--test-isolation=none",
      `--test-timeout=${TEST_TIMEOUT_MS}`,
      `--test-reporter=${reporter}`,
      ...guards.map(
        (guard) => `--test-name-pattern=^${escapeRegExp(guard.title)}$`
      ),
      file,
    ],
    timeoutMs,
    env
  ).pipe(
    Effect.map(({ code, problem, stderr, stdout, timedOut }): RunOutcome => {
      const { complete, tests, unexpected } = parseReport(stdout);

      return {
        code,
        output: `${stdout}\n${stderr}`,
        problem:
          problem ??
          (stderr === ""
            ? undefined
            : `unexpected stderr: ${stderr.slice(0, 400)}`) ??
          (unexpected === undefined
            ? undefined
            : `unexpected stdout: ${unexpected.slice(0, 400)}`) ??
          (complete || timedOut ? undefined : "reporter did not finish"),
        tests: tests.map((test) => ({
          ...test,
          file:
            test.file === undefined ? undefined : path.relative(pkg, test.file),
        })),
        timedOut,
      };
    })
  );

const compile = Effect.fnUntraced(function* compileFixture(
  pkg: string,
  fixture: string,
  control: Control
) {
  const file = fixture.slice(0, -".txt".length);
  const project = "tsconfig.control.json";

  writeFileSync(path.join(pkg, file), readFileSync(path.join(pkg, fixture)), {
    flag: "wx",
  });
  writeFileSync(
    path.join(pkg, project),
    JSON.stringify({ extends: "./tsconfig.json", files: [file], include: [] }),
    { flag: "wx" }
  );

  const bin = fileURLToPath(
    new URL("bin/tsc", import.meta.resolve("typescript/package.json"))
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
    (timedOut ? `tsc ran past ${timeout / 1000} s` : undefined) ??
    (stderr === "" ? undefined : `unexpected stderr: ${stderr.slice(0, 400)}`);

  return { code, file, issue, stdout };
});

const exactDiagnostic = (
  file: string,
  { code, line }: CompileGuard,
  stdout: string
) =>
  new RegExp(
    String.raw`^${escapeRegExp(file)}\(${line},\d+\): error TS${code}: [^\r\n]+(?:\r?\n[ \t]+[^\r\n]+)*\r?\n$`,
    "u"
  ).test(stdout);

// Keep overlay creation bounded too, but never acquire a child slot around a whole control.
const runControls = <A>(work: (control: Control) => Effect.Effect<A>) =>
  Effect.forEach(selected, work, { concurrency: jobs });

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

interface Evidence extends Guard {
  readonly status: Reported["status"] | "missing" | "duplicate";
  readonly detail: string;
  readonly replay?: string | undefined;
}

/** Guards grouped by test file. */
const byFile = (guards: readonly Guard[]) => {
  const files = new Map<string, Guard[]>();

  for (const guard of guards) {
    files.set(guard.file, [...(files.get(guard.file) ?? []), guard]);
  }

  return [...files];
};

const matchesGuard = (guard: Guard, test: Reported) =>
  guard.file === test.file && guard.title === test.title;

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
    const matching = run.tests.filter((test) => matchesGuard(guard, test));
    const [test] = matching;

    if (matching.length > 1) {
      return {
        ...guard,
        detail: `${matching.length} results for this title`,
        status: "duplicate",
      };
    }

    if (test !== undefined) {
      return { ...test, file: guard.file };
    }

    if (run.timedOut) {
      return {
        ...guard,
        detail: `no result within ${timeoutMs / 1000} s`,
        status: "timeout",
      };
    }

    return {
      ...guard,
      detail: `no result: ${run.output.slice(-400)}`,
      status: "missing",
    };
  });

  return { evidence, hung: run.timedOut, issue };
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
      `tsc exited ${positive.code}: ${positive.stdout.trim()}`;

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

  const negative = yield* compile(
    overlay(scratch, pristine, control.id),
    guard.negative,
    control
  );

  if (negative.issue !== undefined) {
    return result("harness failure", negative.issue);
  }

  const expected = `TS${guard.code} at ${negative.file}:${guard.line}`;

  if (negative.code === 0 && negative.stdout === "") {
    return result("NOT CAUGHT", `negative twin compiled; expected ${expected}`);
  }

  return negative.code === 1 &&
    exactDiagnostic(negative.file, guard, negative.stdout)
    ? result("caught", expected)
    : result(
        "harness failure",
        `expected only ${expected}; tsc exited ${negative.code}: ${negative.stdout.trim()}`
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
  const timedOut = evidence.some(({ status }) => status === "timeout");

  if (hung.length > 0 || timedOut) {
    const detail =
      hung.length > 0
        ? `${hung.join(", ")} ran past ${timeoutMs / 1000} s`
        : "guard timed out instead of failing";

    return result("harness failure", detail);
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

/** Runs every selected guard on one unmutated copy: each must pass. */
const runBaseline = Effect.fnUntraced(function* baselineRun(
  selection: readonly Control[],
  pristine: string
) {
  const pkg = pristine;

  const files = new Map<
    string,
    { file: string; guards: Guard[]; env: Readonly<Record<string, string>> }
  >();

  for (const c of selection) {
    if (c.compile !== undefined || runtimeGuardIssue(c, pkg) !== undefined) {
      // Invalid pins are reported by runControl, not passed to Node's name filter.
      continue;
    }

    for (const guard of c.guards) {
      const env = c.env ?? {};
      const key = `${guard.file}\u0000${JSON.stringify(Object.entries(env).toSorted())}`;

      const entry = files.get(key) ?? {
        env,
        file: guard.file,
        guards: [],
      };

      if (!entry.guards.some((g) => g.title === guard.title)) {
        entry.guards.push(guard);
      }

      files.set(key, entry);
    }
  }

  const failures = yield* Effect.forEach(
    files.values(),
    Effect.fnUntraced(function* judgeBaselineFile({ env, file, guards }) {
      const run = yield* runGuards(pkg, file, guards, DEFAULT_TIMEOUT_MS, env);
      const { evidence, hung, issue } = judge(guards, run, DEFAULT_TIMEOUT_MS);

      const processFailure =
        issue ?? (hung ? `ran past ${DEFAULT_TIMEOUT_MS / 1000} s` : undefined);

      return [
        ...(processFailure === undefined
          ? []
          : [{ detail: processFailure, file, title: "Test process" }]),
        ...evidence
          .filter(({ status }) => status !== "passed")
          .map((guard) => ({
            ...guard,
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
        .map((guard) => `\`${guard.file}\`: "${cell(guard.title)}"`)
        .join("<br>")
    : `\`${c.compile.positive}\`: clean<br>\`${c.compile.negative}\`: TS${c.compile.code} at line ${c.compile.line}`;

const table = (results: readonly Result[]) => [
  "| Control | Safety rule | Mutation | Guarding test | Outcome | First failure | Replay token |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...results.map(
    (r) =>
      `| ${r.control.id} | ${cell(r.control.rule)} | ${mutatedFiles(r.control)}: ${cell(r.control.mutation)} | ${guardList(r.control)} | **${r.outcome}** | ${cell(r.detail)} | ${r.replay ? `\`${cell(r.replay)}\`` : ""} |`
  ),
];

type Baseline = Effect.Success<ReturnType<typeof runBaseline>>;

const report = (results: readonly Result[], baseline: Baseline) => {
  const enforced = results.filter((r) => r.control.knownGap === undefined);
  const gaps = results.filter((r) => r.control.knownGap !== undefined);
  const noted = results.filter((r) => r.control.note);

  const noGaps = results.every((r) => r.outcome === "caught")
    ? "None: every control is caught by an existing test."
    : "None declared.";

  return [
    "# Negative controls",
    "",
    // One line per paragraph, as the formatter keeps Markdown.
    "Generated by `node test/controls/run.ts` (`bun run controls`); do not edit by hand. Each control applies one mutation to a throwaway copy of the package and runs only its guarding tests, which must fail; the same tests pass on an unmutated copy (the baseline). A mutation must match exactly once, so a refactor that moves the code it targets makes the control fail as `mutation no longer applies` instead of passing vacuously.",
    "",
    ...(ci
      ? [
          "Strict CI: known gaps, skips, and timeouts cannot satisfy the gate.",
          "",
        ]
      : []),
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
    ...(gaps.length === 0
      ? []
      : [
          ...table(gaps),
          "",
          ...gaps.map((r) => `- **${r.control.id}**: ${r.control.knownGap}`),
          "",
        ]),
    ...(noted.length === 0
      ? []
      : [
          "## Notes",
          "",
          ...noted.map((r) => `- **${r.control.id}**: ${r.control.note}`),
          "",
        ]),
  ].join("\n");
};

const failed = (r: Result) =>
  ci
    ? r.control.knownGap !== undefined || r.outcome !== "caught"
    : r.outcome === "mutation no longer applies" ||
      r.outcome === "harness failure" ||
      (!r.control.knownGap && r.outcome === "NOT CAUGHT");

// ---------- survey ----------

/** Runs `files` whole under `control`'s mutation: the tests that fail under it, by file. */
const surveyControl = Effect.fnUntraced(function* controlSurvey(
  control: Control,
  files: readonly string[],
  scratch: string,
  pristine: string
) {
  const pkg = overlay(scratch, pristine, `${control.id}-survey`);
  const misfit = mutate(control, pkg);

  if (misfit !== undefined) {
    return misfit;
  }

  const lines = yield* Effect.forEach(
    files,
    Effect.fnUntraced(function* surveyFile(file) {
      const run = yield* runGuards(
        pkg,
        file,
        [],
        control.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        control.env ?? {}
      );

      const nonpassing = run.tests.filter(({ status }) => status !== "passed");
      const failures = nonpassing.filter(({ status }) => status !== "skipped");

      return [
        `${control.id} ${file}: ${run.timedOut ? "timed out; " : ""}${failures.length}/${run.tests.length} fail`,
        ...(run.problem === undefined ? [] : [`  ${run.problem}`]),
        ...nonpassing.map((test) =>
          test.status === "failed"
            ? `  ✖ "${test.title}": ${test.detail}`
            : `  ${test.status}: "${test.title}": ${test.detail}`
        ),
      ];
    }),
    { concurrency: "unbounded" }
  );

  return lines.flat().join("\n");
});

// ---------- main ----------

const started = Date.now();

const main = Effect.fnUntraced(function* runSuite(scratch: string) {
  // The one full copy; each mutant links its files.
  const pristine = copyPackage(scratch, "pristine");

  if (survey) {
    const texts = yield* runControls((c) =>
      surveyControl(c, survey, scratch, pristine)
    );

    process.stdout.write(`${texts.join("\n")}\n`);

    return 0;
  }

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

  // CI and partial runs leave the committed record alone.
  if (!ci && only === undefined && changedSince === undefined) {
    writeFileSync(resultsFile, text);
  }

  for (const r of results) {
    if (r.control.knownGap && r.outcome.startsWith("caught")) {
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

let signalExit: number | undefined;

const interrupt = (signal: NodeJS.Signals) => {
  signalExit ??= signal === "SIGINT" ? 130 : 143;
  abort.abort();
};

process.on("SIGINT", interrupt);

process.on("SIGTERM", interrupt);

try {
  const program = Effect.acquireUseRelease(
    Effect.sync(() =>
      realpathSync(mkdtempSync(path.join(tmpdir(), "directorate-controls-")))
    ),
    main,
    (scratch) =>
      Effect.sync(() => {
        if (!keep || abort.signal.aborted) {
          rmSync(scratch, { force: true, recursive: true });
        }
      })
  );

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
