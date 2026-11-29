// Negative controls: each re-introduces one defect into a throwaway copy of the package and requires the tests that
// guard the rule to fail; once per run, those tests must pass on an unmutated copy. `node test/controls/run.ts`
// (`bun run controls`) runs them all and writes RESULTS.md; `--only <id>[,<id>…]` runs some, `--changed [<ref>]` runs
// those whose mutated file or guarding test (or a test helper it imports) changed since `ref` (by default the
// merge-base with v0.2.0-development), `--jobs <n>` bounds the parallelism, `--verbose` prints each mutated run's
// output, `--keep` leaves the throwaway copies in place, and `--survey <file>[,<file>…]` runs whole test files under
// each selected mutation and lists what fails. Exits non-zero when a control is not caught, is caught only by a test
// timing out, runs past its time limit, a mutation no longer applies, or the baseline fails.
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Option, Schema } from "effect";

import {
  changedFiles,
  defaultRef,
  reachedFrom,
  TEST_TIMEOUT_MS,
} from "../changed.ts";
import { controls } from "./catalog.ts";
import type { Control, Edit, Guard } from "./control.ts";
import { ReportLineSchema } from "./reporter.ts";
import type { Reported } from "./reporter.ts";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const repoRoot = path.resolve(packageRoot, "../..");
const resultsFile = fileURLToPath(new URL("RESULTS.md", import.meta.url));
const reporter = fileURLToPath(new URL("reporter.ts", import.meta.url));

/** How long one guarded run may take, wall clock, before it is killed and its control reported by name. */
const DEFAULT_TIMEOUT_MS = 90_000;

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

const jobs = Number(
  argument("--jobs") ?? Math.max(2, availableParallelism() - 2)
);

const keep = process.argv.includes("--keep");

const verbose = process.argv.includes("--verbose");

/** Test files to run whole under each selected mutation, listing what fails: how a control's guard is found. */
const survey = list("--survey");

const unknown = (only ?? []).filter((id) => !controls.some((c) => c.id === id));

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

  return fa - fb || na - nb || sa.localeCompare(sb);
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

// ---------- the throwaway copy ----------

const scratch = mkdtempSync(path.join(tmpdir(), "directorate-controls-"));

/** A copy of the package under `scratch/<name>`, laid out as in the repository so relative paths resolve. */
const copyPackage = (name: string) => {
  const root = path.join(scratch, name);
  const pkg = path.join(root, "packages", "opencode-directorate");

  mkdirSync(pkg, { recursive: true });

  // Everything a test reads (sources, fixtures, agents, skills, docs, a built bundle), but the dependencies and these
  // controls themselves.
  for (const entry of readdirSync(packageRoot)) {
    if (entry !== "node_modules") {
      cpSync(path.join(packageRoot, entry), path.join(pkg, entry), {
        filter: (source) =>
          !source.startsWith(path.join(packageRoot, "test", "controls")),
        recursive: true,
      });
    }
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

/** The one full copy of the package this run makes; each control's copy links its files. */
const pristine = copyPackage("pristine");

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
const overlay = (name: string) => {
  const root = path.join(scratch, name);
  const pkg = path.join(root, "packages", "opencode-directorate");

  linkTree(pristine, pkg);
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

/** Applies `control`'s edits in the copy at `pkg`, each matching exactly once; why one did not, if one did not. */
const mutate = (control: Control, pkg: string) => {
  const misfit = (edit: Edit) => {
    const file = path.join(pkg, edit.file);
    const text = readFileSync(file, "utf-8");
    const found = occurrences(text, edit.find);

    if (found !== 1) {
      return `mutation no longer applies: ${control.id} ${edit.file} (matched ${found} times, expected once)`;
    }

    // A new file, not a write through the hard link the pristine copy shares.
    rmSync(file);
    writeFileSync(file, text.replace(edit.find, edit.replace));
  };

  return control.edits.map(misfit).find((why) => why !== undefined);
};

// ---------- running the guards ----------

const escapeRegExp = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

interface RunOutcome {
  readonly timedOut: boolean;
  readonly tests: readonly Reported[];
  readonly output: string;
}

const decodeLine = Schema.decodeUnknownOption(ReportLineSchema);

/** The results the controls' reporter printed, one JSON line per top-level test. */
const parseReport = (output: string) =>
  output
    .split("\n")
    .flatMap((line) =>
      Option.toArray(decodeLine(line)).map(({ reported }) => reported)
    );

/** Runs `guards` (all in one test file; every test in it when none) in the copy at `pkg`, killed past `timeoutMs`. */
const runGuards = async (
  pkg: string,
  file: string,
  guards: readonly Guard[],
  timeoutMs: number,
  env: Readonly<Record<string, string>>
): Promise<RunOutcome> => {
  const home = path.join(pkg, "..", "..", "home");
  mkdirSync(home, { recursive: true });

  const child = spawn(
    process.execPath,
    [
      "--test",
      // In-process, so a failure keeps its causes for the reporter (a child process sends only their inspection).
      "--test-isolation=none",
      `--test-timeout=${TEST_TIMEOUT_MS}`,
      `--test-reporter=${reporter}`,
      ...guards.map(
        (guard) => `--test-name-pattern=^${escapeRegExp(guard.title)}$`
      ),
      file,
    ],
    {
      cwd: pkg,
      detached: true,
      // The tests isolate their own state roots; these keep anything else they touch out of the real ones too.
      env: {
        ...process.env,
        DIRECTORATE_STATE_DIR: path.join(home, "state"),
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_STATE_HOME: path.join(home, ".local", "state"),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  let output = "";
  let timedOut = false;

  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });

  const timer = setTimeout(() => {
    timedOut = true;

    if (child.pid !== undefined) {
      process.kill(-child.pid, "SIGKILL");
    }
  }, timeoutMs);

  await once(child, "close");
  clearTimeout(timer);

  return { output, tests: parseReport(output), timedOut };
};

/** Runs `work` over `items`, at most `jobs` at a time, keeping their order. */
const pool = async <A, B>(
  items: readonly A[],
  work: (item: A) => Promise<B>
): Promise<B[]> => {
  const results: B[] = [];
  const queue = items.entries();

  const worker = async (): Promise<void> => {
    const next = queue.next();

    if (next.done === true) {
      return;
    }

    const [at, item] = next.value;
    results[at] = await work(item);

    return worker();
  };

  await Promise.all(
    Array.from({ length: Math.min(jobs, items.length) }, worker)
  );

  return results;
};

// ---------- controls and the baseline ----------

type Outcome =
  | "caught"
  | "caught: timeout"
  | "NOT CAUGHT"
  | "mutation no longer applies"
  | "harness failure";

interface Result {
  readonly control: Control;
  readonly outcome: Outcome;
  readonly detail: string;
  readonly replay: string | undefined;
  readonly seconds: number;
}

/** A test that failed by outliving node --test's timeout, which names no broken rule. */
const TIMED_OUT = /^test timed out after \d+ms/u;

/** Guards grouped by test file. */
const byFile = (guards: readonly Guard[]) => {
  const files = new Map<string, Guard[]>();

  for (const guard of guards) {
    files.set(guard.file, [...(files.get(guard.file) ?? []), guard]);
  }

  return [...files];
};

/** A guard's result in `run`, if it has one. */
const outcomeOf = (run: RunOutcome, guard: Guard) =>
  run.tests.find((test) => test.title === guard.title);

/** What one test file's run says of its guards: a hang, a guard with no result, or each guard's result. */
const judge = (file: string, guards: readonly Guard[], run: RunOutcome) => {
  if (run.timedOut) {
    return { hung: true, results: [], silent: [] };
  }

  const results = guards.flatMap((guard) =>
    Option.toArray(Option.fromNullishOr(outcomeOf(run, guard))).map((test) => ({
      file,
      test,
    }))
  );

  const silent = guards.flatMap((guard) =>
    outcomeOf(run, guard) === undefined
      ? [`no result for "${guard.title}" in ${file}: ${run.output.slice(-400)}`]
      : []
  );

  return { hung: false, results, silent };
};

const runControl = async (control: Control): Promise<Result> => {
  const started = Date.now();
  const timeoutMs = control.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const result = (
    outcome: Outcome,
    detail: string,
    replay?: string
  ): Result => ({
    control,
    detail,
    outcome,
    replay,
    seconds: Math.round((Date.now() - started) / 100) / 10,
  });

  const pkg = overlay(control.id);
  const misfit = mutate(control, pkg);

  if (misfit !== undefined) {
    return result("mutation no longer applies", misfit);
  }

  if (control.guards.length === 0) {
    return result("NOT CAUGHT", "no guarding test is named");
  }

  const judged = await Promise.all(
    byFile(control.guards).map(async ([file, guards]) => {
      const run = await runGuards(
        pkg,
        file,
        guards,
        timeoutMs,
        control.env ?? {}
      );

      if (verbose) {
        process.stderr.write(`--- ${control.id} ${file}\n${run.output}\n`);
      }

      return { file, ...judge(file, guards, run) };
    })
  );

  const hung = judged.filter((j) => j.hung).map((j) => j.file);

  if (hung.length > 0 && !control.hangs) {
    return result(
      "harness failure",
      `${hung.join(", ")} ran past ${timeoutMs / 1000} s, and a hang is not this control's failure mode`
    );
  }

  const silent = judged.flatMap((j) => j.silent);

  if (silent.length > 0) {
    return result("harness failure", silent.join("; "));
  }

  const results = judged.flatMap((j) => j.results);
  const passes = results.filter(({ test }) => test.passed);

  if (passes.length > 0) {
    return result(
      "NOT CAUGHT",
      `still passes: ${passes.map(({ file, test }) => `${file}: "${test.title}"`).join("; ")}`
    );
  }

  const timedOut = results.filter(({ test }) => TIMED_OUT.test(test.detail));

  if (timedOut.length > 0 && !control.hangs) {
    return result(
      "harness failure",
      `failed only by timing out, not on its assertion: ${timedOut.map(({ file, test }) => `${file}: "${test.title}"`).join("; ")}`
    );
  }

  const [first] = results;

  if (first === undefined) {
    return result("caught: timeout", `no answer within ${timeoutMs / 1000} s`);
  }

  return result(
    "caught",
    first.test.detail,
    results.find(({ test }) => test.replay !== undefined)?.test.replay
  );
};

interface BaselineFailure {
  readonly file: string;
  readonly title: string;
  readonly detail: string;
}

/** Runs every selected guard on one unmutated copy: each must pass. */
const runBaseline = async (
  selection: readonly Control[]
): Promise<BaselineFailure[]> => {
  const pkg = pristine;

  const files = new Map<
    string,
    { file: string; guards: Guard[]; env: Readonly<Record<string, string>> }
  >();

  for (const c of selection) {
    for (const guard of c.guards) {
      const key = `${guard.file}\u0000${JSON.stringify(c.env ?? {})}`;

      const entry = files.get(key) ?? {
        env: c.env ?? {},
        file: guard.file,
        guards: [],
      };

      if (!entry.guards.some((g) => g.title === guard.title)) {
        entry.guards.push(guard);
      }

      files.set(key, entry);
    }
  }

  const failures = await pool(
    [...files.values()],
    async ({ env, file, guards }) => {
      const run = await runGuards(pkg, file, guards, DEFAULT_TIMEOUT_MS, env);

      return guards.flatMap((guard) => {
        const test = outcomeOf(run, guard);

        if (test?.passed) {
          return [];
        }

        return [
          {
            detail: run.timedOut
              ? "timed out"
              : (test?.detail ?? `no result: ${run.output.slice(-400)}`),
            file,
            title: guard.title,
          },
        ];
      });
    }
  );

  return failures.flat();
};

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
  [...new Set(c.edits.map((edit) => `\`${edit.file}\``))].join(", ");

const guardList = (c: Control) =>
  c.guards.map((guard) => `\`${guard.file}\`: "${guard.title}"`).join("<br>");

const table = (results: readonly Result[]) => [
  "| Control | Safety rule | Mutation | Guarding test | Outcome | First failure | Replay token |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...results.map(
    (r) =>
      `| ${r.control.id} | ${cell(r.control.rule)} | ${mutatedFiles(r.control)}: ${cell(r.control.mutation)} | ${guardList(r.control)} | **${r.outcome}** | ${cell(r.detail)} | ${r.replay ? `\`${r.replay}\`` : ""} |`
  ),
];

const report = (
  results: readonly Result[],
  baseline: readonly BaselineFailure[]
) => {
  const enforced = results.filter((r) => !r.control.knownGap);
  const gaps = results.filter((r) => r.control.knownGap);
  const noted = results.filter((r) => r.control.note);

  return [
    "# Negative controls",
    "",
    // One line per paragraph, as the formatter keeps Markdown.
    "Generated by `node test/controls/run.ts` (`bun run controls`); do not edit by hand. Each control applies one mutation to a throwaway copy of the package and runs only its guarding tests, which must fail; the same tests pass on an unmutated copy (the baseline). A mutation must match exactly once, so a refactor that moves the code it targets makes the control fail as `mutation no longer applies` instead of passing vacuously.",
    "",
    baseline.length === 0
      ? "Baseline: every guarding test passes unmutated."
      : `Baseline: **${baseline.length} guarding test(s) fail unmutated**: ${baseline.map((b) => `\`${b.file}\`: "${b.title}" (${cell(b.detail)})`).join("; ")}`,
    "",
    ...table(enforced),
    "",
    "## Known gaps",
    "",
    gaps.length === 0
      ? "None: every control is caught by an existing test."
      : "These mutations re-introduce a defect that no existing test catches. They do not fail the run (only a mutation that no longer applies does); each needs a test.",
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
  r.outcome === "mutation no longer applies" ||
  r.outcome === "harness failure" ||
  (!r.control.knownGap && r.outcome === "NOT CAUGHT");

// ---------- survey ----------

/** Runs `files` whole under `control`'s mutation: the tests that fail under it, by file. */
const surveyControl = async (control: Control, files: readonly string[]) => {
  const pkg = overlay(`${control.id}-survey`);
  const misfit = mutate(control, pkg);

  if (misfit !== undefined) {
    return misfit;
  }

  const lines = await Promise.all(
    files.map(async (file) => {
      const run = await runGuards(
        pkg,
        file,
        [],
        control.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        control.env ?? {}
      );

      const failing = run.tests.filter((test) => !test.passed);

      return [
        `${control.id} ${file}: ${run.timedOut ? "timed out; " : ""}${failing.length}/${run.tests.length} fail`,
        ...failing.map((test) => `  ✖ "${test.title}": ${test.detail}`),
      ];
    })
  );

  return lines.flat().join("\n");
};

// ---------- main ----------

const started = Date.now();

const main = async () => {
  if (survey) {
    const texts = await pool(selected, (c) => surveyControl(c, survey));
    process.stdout.write(`${texts.join("\n")}\n`);

    return 0;
  }

  const [baseline, results] = await Promise.all([
    runBaseline(selected),
    pool(selected, async (c) => {
      const r = await runControl(c);
      process.stderr.write(`${c.id}: ${r.outcome} (${r.seconds} s)\n`);

      return r;
    }),
  ]);

  const text = report(results, baseline);
  process.stdout.write(text);

  // A partial run leaves the committed record alone.
  if (only === undefined && changedSince === undefined) {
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

  const slowest = results
    .toSorted((a, b) => b.seconds - a.seconds)
    .slice(0, 5)
    .map((r) => `${r.control.id} ${r.seconds} s`);

  process.stderr.write(`\nslowest: ${slowest.join(", ")}\n`);

  process.stderr.write(
    `${results.length} controls, ${bad.length} failing, baseline ${baseline.length === 0 ? "green" : "red"}, ${Math.round((Date.now() - started) / 1000)} s\n`
  );

  return bad.length > 0 || baseline.length > 0 ? 1 : 0;
};

try {
  process.exitCode = await main();
} finally {
  if (!keep) {
    rmSync(scratch, { force: true, recursive: true });
  }
}
