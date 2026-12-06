import { afterAll, test } from "bun:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Data, Effect, Schedule } from "effect";

class GuardStartupError extends Data.TaggedError("GuardStartupError")<{
  readonly cause?: unknown;
  readonly message: string;
}> {}

const fixtureRoots: string[] = [];
const pending: Promise<unknown>[] = [];

// Bundle the runner once. Each subprocess loads its own catalog and resolves
// packages at runtime through the same node_modules as the normal runner.
const runner = await Bun.build({
  entrypoints: [path.join(import.meta.dirname, "run.ts")],
  external: [path.join(import.meta.dirname, "catalog.ts")],
  minify: true,
  packages: "external",
  target: "bun",
});

assert.equal(runner.success, true);

assert.deepEqual(runner.logs, []);

const [runnerOutput] = runner.outputs;

assert.ok(runnerOutput);

const runnerSource = await runnerOutput.text();

afterAll(async () => {
  await Promise.allSettled(pending);

  for (const root of fixtureRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

const absentGuards = `
  control("A15", "failure", [], { knownGap: "cannot waive missing pins" }),
  control("A16", "failure", [{ ...guard, file: "test/nonexistent.test.ts" }]),
  control("A17", "failure", [{ ...guard, title: "unregistered title" }]),
  control("A18", "failure", [{ ...guard, title: "" }])
`;

const makeFixture = () => {
  const root = mkdtempSync(path.join(tmpdir(), "controls-test-"));
  fixtureRoots.push(root);

  const pkg = path.join(root, "packages", "opencode-directorate");
  const folder = path.join(pkg, "test", "controls");
  mkdirSync(folder, { recursive: true });
  symlinkSync(
    fileURLToPath(new URL("../../node_modules", import.meta.url)),
    path.join(pkg, "node_modules")
  );

  writeFileSync(path.join(folder, "run.ts"), runnerSource);

  // The fixture uses real bun test runs, without running the production controls.
  writeFileSync(path.join(pkg, "package.json"), '{"type":"module"}\n');
  writeFileSync(path.join(pkg, "mode.ts"), 'export const mode = "clean";\n');
  const catalogFile = path.join(folder, "catalog.ts");

  writeFileSync(
    catalogFile,
    `
    const control = (id, mode, guards, flags) => ({
      id, tier: "contract", rule: id, mutation: mode, guards,
      edits: [{ file: "mode.ts", find: '"clean"', replace: JSON.stringify(mode) }],
      ...flags
    });
    const guard = { failure: "Failure: fixture assertion", file: "test/a.test.ts", title: "suite & witness exact (guard)" };
    export const controls = [
      control("A1", "failure", [guard, { ...guard, file: "test/b.test.ts" }]),
      control("A2", "skip", [guard]),
      control("A3", "timeout", [guard]),
      control("A4", "failure", [guard], { knownGap: "still recorded" }),
      control("A5", "duplicate", [guard]),
      control("A6", "missing", [guard]),
      control("A7", "wall timeout", [guard], { timeoutMs: 1 }),
      control("A9", "runner", [guard]),
      control("A12", "stdout", [guard]),
      control("A13", "stderr", [guard], { tier: "regression" }),
      control("A27", "exception", [guard])
    ];
  `
  );

  const guardFile = `
    import { describe, test } from "bun:test";
    import { mode } from "../mode.ts";
    const title = ["exact", "(guard)"].join(" ");
    if (mode === "runner") throw new Error("module initialization failed");
    const register = mode === "skip" ? test.skip : test;
    describe("suite & witness", () => {
      if (mode !== "missing") register(title, { timeout: 20 }, async () => {
        if (mode === "timeout") await new Promise((resolve) => setTimeout(resolve, 100));
        if (mode === "wall timeout") await new Promise((resolve) => setTimeout(resolve, 500));
        if (mode === "stdout") process.stdout.write("unexpected guard output\\n");
        if (mode === "stderr") process.stderr.write("\\nunexpected guard error\\n");
        if (mode === "exception") throw new TypeError("Failure: fixture assertion");
        if (mode !== "clean") throw new Error(
          'Failure: fixture assertion\\nreplay: check(arbitrary, property, { replay: "fixture-token" })'
        );
      });
      if (mode === "duplicate") test(title, () => {});
    });
  `;

  writeFileSync(path.join(pkg, "test", "a.test.ts"), guardFile);
  writeFileSync(path.join(pkg, "test", "b.test.ts"), guardFile);
  const stray = path.join(pkg, "test", "stray", "test");
  mkdirSync(stray, { recursive: true });
  writeFileSync(
    path.join(stray, "a.test.ts"),
    guardFile.replace('from "../mode.ts"', 'from "../../../mode.ts"')
  );

  const run = (...args: string[]) => {
    const scratch = mkdtempSync(path.join(root, "scratch-"));

    const child = Bun.spawn(
      [process.execPath, "test/controls/run.ts", "--jobs", "2", ...args],
      {
        cwd: pkg,
        // Each compiler only checks one tiny source file; --jobs supplies the parallelism.
        env: { ...process.env, GOMAXPROCS: "1", TMPDIR: scratch },
        stderr: "pipe",
        stdin: "ignore",
        stdout: "pipe",
        timeout: 30_000,
      }
    );

    const result = Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]).then(([status, stdout, stderr]) => {
      assert.deepEqual(readdirSync(scratch), [], stderr);
      assert.equal(existsSync(path.join(folder, "RESULTS.md")), false);

      return { status, stderr, stdout };
    });

    pending.push(result);

    return result;
  };

  return { catalogFile, folder, guardFile, pkg, root, run };
};

const addControls = (catalogFile: string, additions: string) => {
  writeFileSync(
    catalogFile,
    `${readFileSync(catalogFile, "utf-8")}\ncontrols.push(${additions});\n`
  );
};

test.concurrent("controls report every strict outcome and enforce tier and ID selection", async () => {
  const { run } = makeFixture();

  const [strict, intersection, ...invalidOptions] = await Promise.all([
    run("--ci"),
    run("--id", "A1,A13", "--tier", "contract"),
    run("--ci", "--only", "A1"),
    run("--ci", "--id", "A1"),
    run("--ci", "--tier", "contract"),
    run("--tier"),
    run("--tier", "other"),
  ]);

  for (const invalid of invalidOptions) {
    assert.equal(invalid.status, 2);
  }

  for (const invalidTier of invalidOptions.slice(3)) {
    assert.equal(
      invalidTier.stderr,
      "--tier requires contract or regression\n"
    );
    assert.equal(invalidTier.stdout, "");
  }

  assert.equal(strict.status, 1, strict.stderr);
  assert.match(
    strict.stderr,
    /11 controls, 10 failing, baseline green/u,
    strict.stdout
  );

  assert.match(
    strict.stdout,
    /11 controls, 10 failing, baseline green, \d+ s/u
  );
  assert.match(strict.stdout, /Tiers: 10 contract, 1 regression\./u);
  assert.match(
    strict.stdout,
    /A1 \| .*`test\/a\.test\.ts`.*`test\/b\.test\.ts`.*\*\*caught\*\* \| Failure: fixture assertion .* \| `fixture-token`/u
  );
  assert.match(strict.stdout, /A2 \| .*\*\*harness failure\*\* \| .*skipped/u);
  assert.match(
    strict.stdout,
    /A3 \| .*\*\*harness failure\*\* \| guard timed out/u
  );
  assert.match(strict.stdout, /A4 \| .*\*\*caught\*\*/u);
  assert.match(strict.stdout, /\*\*A4\*\*: still recorded/u);
  assert.match(
    strict.stdout,
    /A5 \| .*\*\*harness failure\*\* \| .*duplicate/u
  );
  assert.match(strict.stdout, /A6 \| .*\*\*harness failure\*\* \| .*missing/u);
  assert.match(strict.stdout, /A7 \| .*\*\*harness failure\*\* \| .*ran past/u);
  assert.match(
    strict.stdout,
    /A9 \| .*\*\*harness failure\*\* \| .*module initialization failed/u
  );
  assert.match(
    strict.stdout,
    /A12 \| .*\*\*harness failure\*\* \| .*unexpected stdout: unexpected guard output/u
  );
  assert.match(
    strict.stdout,
    /A13 \| .*\*\*harness failure\*\* \| .*unexpected stderr: *unexpected guard error/u
  );
  assert.match(
    strict.stdout,
    /A27 \| .*\*\*harness failure\*\* \| .*expected failure containing .*fixture assertion/u
  );
  assert.equal(intersection.status, 0, intersection.stderr);
  assert.match(intersection.stderr, /1 controls, 0 failing, baseline green/u);
  assert.match(intersection.stdout, /Tiers: 1 contract, 0 regression\./u);
  assert.match(intersection.stdout, /^\| A1 \| contract \|/mu);
  assert.doesNotMatch(intersection.stdout, /^\| A13 \|/mu);
}, 35_000);

test.concurrent("duplicate control IDs are rejected even outside the selection", async () => {
  const { catalogFile, run } = makeFixture();
  const catalog = readFileSync(catalogFile, "utf-8");

  writeFileSync(catalogFile, `${catalog}\ncontrols.push(controls[1]);\n`);

  for (const duplicate of await Promise.all([
    run("--applies", "--only", "A1"),
    run("--ci"),
    run("--only", "A1"),
  ])) {
    assert.equal(duplicate.status, 2, duplicate.stderr);
    assert.equal(duplicate.stderr, "duplicate control id: A2\n");
    assert.equal(duplicate.stdout, "");
  }
}, 35_000);

test.concurrent("stable guard IDs distinguish the intended assertion, watchdog, unrelated assertion and stuck teardown", async () => {
  const { catalogFile, pkg, run } = makeFixture();
  const file = "test/stable.test.ts";

  const target = `{
    file: "${file}", caseId: "fixture-case", assertionId: "fixture-assertion",
    title: "original human title"
  }`;

  addControls(
    catalogFile,
    `
    control("A30", "caught", [${target}]),
    control("A31", "watchdog", [${target}]),
    control("A32", "unrelated", [${target}]),
    control("A33", "teardown", [${target}], { timeoutMs: 1_500 })
  `
  );
  writeFileSync(
    path.join(pkg, file),
    `
    import { afterAll, test } from "bun:test";
    import assert from "node:assert/strict";
    import { Effect } from "effect";
    import { checkpoints } from ${JSON.stringify(fileURLToPath(new URL("../sync.ts", import.meta.url)))};
    import { mode } from "../mode.ts";
    afterAll(() => {
      if (mode === "teardown") return new Promise(() => setInterval(() => {}, 1000));
    });
    test("[case:fixture-case] renamed human title", async () => {
      if (mode === "watchdog") {
        await Effect.runPromise(checkpoints.pipe(
          Effect.flatMap((sync) => sync.watchdog("fixture checkpoint", Effect.never, { duration: "5 millis" }))
        ));
      }
      if (mode === "unrelated") assert.fail("[assert:different] different human assertion");
      if (mode !== "clean") assert.fail("[assert:fixture-assertion] updated human assertion");
    });
  `
  );

  const result = await run("--only", "A30,A31,A32,A33");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /4 controls, 3 failing, baseline green/u);
  assert.match(
    result.stdout,
    /A30 \| .*\*\*caught\*\* \| \[assert:fixture-assertion\] updated human assertion/u
  );
  assert.match(
    result.stdout,
    /A31 \| .*\*\*harness failure\*\* \| .*Harness watchdog \[fixture checkpoint\] timed out/u
  );
  assert.match(
    result.stdout,
    /A32 \| .*\*\*harness failure\*\* \| .*expected assertion \[assert:fixture-assertion\].*different human assertion/u
  );
  assert.match(
    result.stdout,
    /A33 \| .*\*\*harness failure\*\* \| .*matched the assertion but teardown ran past/u
  );
}, 35_000);

const assertAbsentGuards = (stdout: string) => {
  assert.match(stdout, /A1 \| .*\*\*caught\*\*/u);
  assert.match(
    stdout,
    /A15 \| .*\*\*harness failure\*\* \| no guarding test is named/u
  );
  assert.match(
    stdout,
    /A16 \| .*\*\*harness failure\*\* \| missing guard file/u
  );
  assert.match(
    stdout,
    /A17 \| .*\*\*harness failure\*\* \| .*"unregistered title" missing/u
  );
  assert.match(
    stdout,
    /A18 \| .*\*\*harness failure\*\* \| missing guard title/u
  );
};

test.concurrent("a dirty baseline prevents controls from being caught", async () => {
  const { guardFile, pkg, run } = makeFixture();
  writeFileSync(
    path.join(pkg, "test", "a.test.ts"),
    guardFile.replace(
      'if (mode !== "clean") throw',
      'if (mode === "clean") process.stdout.write("tests 1\\n");\n      if (mode !== "clean") throw'
    )
  );
  const adHoc = await run("--only", "A12,A13");
  assert.equal(adHoc.status, 1, adHoc.stderr);
  assert.match(adHoc.stderr, /2 controls, 2 failing, baseline red/u);
  assert.match(adHoc.stdout, /Baseline: .*tests 1/u);
  assert.doesNotMatch(adHoc.stdout, /\*\*caught\b/u);
}, 35_000);

test.concurrent.each([
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)(
  "%s stops the active guard group and removes scratch",
  async (signal, code) => {
    const { pkg, root } = makeFixture();
    const scratch = path.join(root, "scratch");
    mkdirSync(scratch);
    const readyFile = path.join(root, "ready");

    const grandchild = `
    import { renameSync, writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(`${readyFile}.tmp`)}, [process.ppid, process.pid].join(" "));
    renameSync(${JSON.stringify(`${readyFile}.tmp`)}, ${JSON.stringify(readyFile)});
    setInterval(() => {}, 1000);
  `;

    writeFileSync(
      path.join(pkg, "test", "a.test.ts"),
      `
    import { describe, test } from "bun:test";
    import { spawn } from "node:child_process";
    describe("suite & witness", () => {
      test("exact (guard)", { timeout: 60_000 }, () => {
        return new Promise((resolve) => {
          spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], {
            stdio: "inherit",
          }).once("exit", resolve);
        });
      });
    });
    `
    );

    const child = Bun.spawn(
      [process.execPath, "test/controls/run.ts", "--applies", "--only", "A13"],
      {
        cwd: pkg,
        env: { ...process.env, TMPDIR: scratch },
        killSignal: "SIGKILL",
        stderr: "pipe",
        stdout: "ignore",
        timeout: 40_000,
      }
    );

    const stderr = new Response(child.stderr).text();
    let guardGroup: number | undefined;

    try {
      const watched = Effect.acquireUseRelease(
        Effect.sync(() => watch(root)),
        (watcher) =>
          Effect.callback<undefined, GuardStartupError>((resume) => {
            watcher.on("change", () => {
              if (existsSync(readyFile)) {
                resume(Effect.undefined);
              }
            });
            watcher.on("error", (cause) =>
              resume(
                Effect.fail(
                  new GuardStartupError({
                    cause,
                    message: "guard watcher failed",
                  })
                )
              )
            );
          }),
        (watcher) => Effect.sync(() => watcher.close())
      );

      // A rename notification may omit the destination or be missed entirely.
      const polled = Effect.sync(() => existsSync(readyFile)).pipe(
        Effect.repeat({
          schedule: Schedule.spaced(50),
          until: (ready) => ready,
        }),
        Effect.asVoid
      );

      const exited = Effect.promise(() => child.exited).pipe(
        Effect.flatMap((status) =>
          Effect.promise(() => stderr).pipe(
            Effect.flatMap((output) =>
              Effect.fail(
                new GuardStartupError({
                  message: `controls runner exited (${status}) before the guard was ready:\n${output}`,
                })
              )
            )
          )
        )
      );

      await Effect.runPromise(
        Effect.raceAllFirst([watched, polled, exited]).pipe(
          Effect.timeoutOrElse({
            duration: 30_000,
            orElse: () =>
              Effect.fail(
                new GuardStartupError({
                  message: "guard did not start within 30 seconds",
                })
              ),
          })
        )
      );

      const [guardPid, grandchildPid] = readFileSync(readyFile, "utf-8")
        .split(" ")
        .map(Number);

      assert.ok(guardPid && grandchildPid);
      guardGroup = guardPid;
      assert.match(readdirSync(scratch).join(" "), /^directorate-controls-/u);

      child.kill(signal);
      assert.equal(await child.exited, code, await stderr);
      assert.equal(await stderr, "");
      assert.deepEqual(readdirSync(scratch), []);

      const statuses = Bun.spawnSync([
        "ps",
        "-o",
        "stat=",
        "-p",
        `${guardPid},${grandchildPid}`,
      ]);

      assert.equal(statuses.stderr.toString(), "");

      // A recently orphaned descendant may still appear as a zombie.
      assert.doesNotMatch(statuses.stdout.toString(), /^\s*[^Z\s]/mu);
      guardGroup = undefined;
    } finally {
      child.kill("SIGKILL");

      if (guardGroup !== undefined) {
        try {
          process.kill(-guardGroup, "SIGKILL");
        } catch (error) {
          assert.ok(
            error instanceof Error && "code" in error && error.code === "ESRCH"
          );
        }
      }

      await child.exited;
    }
  },
  45_000
);

test.concurrent("applies runs pristine generated registrations without editing source", async () => {
  const { catalogFile, pkg, run } = makeFixture();
  const file = path.join(pkg, "mode.ts");
  const before = readFileSync(file, "utf-8");
  addControls(
    catalogFile,
    'control("A14", "failure", [guard], { tier: "regression" })'
  );

  const clean = await run(
    "--applies",
    "--only",
    "A1,A13",
    "--tier",
    "regression"
  );

  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(
    clean.stdout,
    "1 controls checked, 0 failing\nTiers: 0 contract, 1 regression.\n"
  );
  assert.equal(readFileSync(file, "utf-8"), before);
}, 35_000);

const badRegistrations = [
  ["A19", "before rename", "missing"],
  ["A20", "absent", "missing"],
  ["A21", "duplicate", "duplicate: 2 results"],
  ["A22", "skipped", "skipped"],
] as const;

test.concurrent("applies rejects every bad guard registration and mutation pin", async () => {
  const { catalogFile, guardFile, pkg, run } = makeFixture();

  const additions = [
    absentGuards,
    ...badRegistrations.map(
      ([id, title]) =>
        `control("${id}", "failure", [{ ...guard, title: "suite & witness ${title} (guard)" }])`
    ),
    'control("A26", "failure", [{ ...guard, file: "test/dirty.test.ts", title: "dirty baseline" }])',
    'control("A28", "failure", [{ ...guard, failure: " \\t " }])',
  ];

  writeFileSync(
    path.join(pkg, "test", "a.test.ts"),
    `${guardFile}
describe("suite & witness", () => {
  test("after rename (guard)", () => {});
  test("duplicate (guard)", () => {});
  test("duplicate (guard)", () => {});
  test.skip("skipped (guard)", () => {});
});
`
  );
  writeFileSync(
    path.join(pkg, "test", "dirty.test.ts"),
    `import { test } from "bun:test";
test("dirty baseline", () => process.stdout.write("dirty baseline output\\n"));
`
  );

  for (const matches of [0, 2]) {
    const file = `mode-${matches}.ts`;
    writeFileSync(
      path.join(pkg, file),
      readFileSync(path.join(pkg, "mode.ts"), "utf-8").repeat(matches)
    );
    additions.push(
      `control("A${23 + matches}", "failure", [guard], { edits: [{ file: "${file}", find: '"clean"', replace: '"failure"' }] })`
    );
  }

  addControls(catalogFile, additions.join(",\n"));

  const invalid = await run(
    "--applies",
    "--only",
    "A4,A15,A16,A17,A18,A19,A20,A21,A22,A23,A25,A26,A28"
  );

  assert.equal(invalid.status, 1, invalid.stderr);
  assert.equal(
    invalid.stdout,
    "13 controls checked, 12 failing\nTiers: 13 contract, 0 regression.\n"
  );
  assert.match(
    invalid.stderr,
    /A26 .*unexpected stdout: dirty baseline output/u
  );
  assert.match(invalid.stderr, /no guarding test is named: A15/u);
  assert.match(invalid.stderr, /missing guard file: A16/u);
  assert.match(
    invalid.stderr,
    /A17 test\/a\.test\.ts: "unregistered title" missing/u
  );
  assert.match(invalid.stderr, /missing guard title: A18/u);
  assert.match(invalid.stderr, /missing expected failure: A28/u);

  for (const [id, title, detail] of badRegistrations) {
    assert.ok(
      invalid.stderr.includes(
        `${id} test/a.test.ts: "suite & witness ${title} (guard)" ${detail}`
      ),
      invalid.stderr
    );
  }

  assert.match(
    invalid.stderr,
    /A23 mode-0\.ts \(matched 0 times, expected once\)/u
  );
  assert.match(
    invalid.stderr,
    /A25 mode-2\.ts \(matched 2 times, expected once\)/u
  );
}, 35_000);

test.concurrent("compile controls require a clean twin and exactly the pinned diagnostic", async () => {
  const { catalogFile, pkg, root, run } = makeFixture();
  copyFileSync(
    new URL("../../../../tsconfig.base.json", import.meta.url),
    path.join(root, "tsconfig.base.json")
  );
  writeFileSync(
    path.join(pkg, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        composite: false,
        incremental: false,
        // The twins only use Number.toFixed; avoid loading newer standard libraries in every compiler process.
        lib: ["ES5"],
        rootDir: ".",
        types: [],
      },
      extends: "../../tsconfig.base.json",
    })
  );

  const fixtures = "test/controls/fixtures";

  mkdirSync(path.join(pkg, fixtures));
  const positive = `${fixtures}/positive.ts.txt`;
  const negative = `${fixtures}/negative.ts.txt`;
  const operation = "value.count.toFixed()";
  const checked = `export const checks = (value: { count?: number }) => value.count?.toFixed();\n`;
  const rejected = `\n// Moving the operation to a different line must not break the pin.\n\n${checked.replace("?.", ".")}`;

  for (const [file, source] of [
    [positive, checked],
    [negative, rejected],
  ] as const) {
    writeFileSync(path.join(pkg, file), source);
  }

  const catalog = readFileSync(catalogFile, "utf-8");
  writeFileSync(
    catalogFile,
    `${catalog}
      // This catalog keeps only the absent runtime guards next to the compile twins.
      controls.splice(0, controls.length, ${absentGuards});
      const compile = (id, pins) => ({
        id, tier: "contract", rule: id, mutation: id, edits: [], guards: [],
        compile: { code: 18048, operation: ${JSON.stringify(operation)}, positive: ${JSON.stringify(positive)}, negative: ${JSON.stringify(negative)}, ...pins }
      });
      controls.push(
        compile("A1", {}),
        compile("A2", { code: 2322 }),
        compile("A3", { negative: ${JSON.stringify(`${fixtures}/wrong-operation.ts.txt`)} }),
        compile("A4", { negative: ${JSON.stringify(`${fixtures}/extra-error.ts.txt`)} }),
        compile("A5", { positive: ${JSON.stringify(`${fixtures}/extra-error.ts.txt`)} }),
        compile("A6", { negative: ${JSON.stringify(`${fixtures}/no-error.ts.txt`)} })
      );
    `
  );
  writeFileSync(
    path.join(pkg, fixtures, "wrong-operation.ts.txt"),
    `${rejected.replace(operation, `value.count.toString(); // ${operation}`)}`
  );
  writeFileSync(
    path.join(pkg, fixtures, "extra-error.ts.txt"),
    `${rejected}export const other: number = false;\n`
  );
  writeFileSync(
    path.join(pkg, fixtures, "no-error.ts.txt"),
    checked.replace("count?:", "count:").replace("?.", ".")
  );

  // Exercise every compiler diagnostic and all absent runtime guards in one
  // ad hoc report, then verify both a clean and a failed pin through --applies.
  const [pins, compiled] = await Promise.all([
    run("--applies", "--only", "A1,A2"),
    run("--only", "A1,A2,A3,A4,A5,A6,A15,A16,A17,A18"),
  ]);

  assert.equal(pins.status, 1, pins.stderr);
  assert.match(pins.stdout, /2 controls checked, 1 failing/u);
  assert.match(pins.stderr, /^A2: expected only TS2322/mu);

  assert.equal(compiled.status, 1, compiled.stderr);
  assert.match(compiled.stderr, /10 controls, 9 failing, baseline red/u);
  assertAbsentGuards(compiled.stdout);
  assert.match(
    compiled.stdout,
    /A1 \| .* \*\*caught\*\* \| TS18048 at .*negative\.ts: "value\.count\.toFixed\(\)"/u
  );
  assert.match(
    compiled.stdout,
    /A2 \| .* \*\*harness failure\*\* \| expected only TS2322/u
  );
  assert.match(
    compiled.stdout,
    /A3 \| .* \*\*harness failure\*\* \| expected only TS18048 at .*wrong-operation\.ts/u
  );
  assert.match(
    compiled.stdout,
    /A4 \| .* \*\*harness failure\*\* \| expected only TS18048 at .*extra-error\.ts.*error TS2322/u
  );
  assert.match(
    compiled.stdout,
    /A5 \| .* \*\*harness failure\*\* \| positive twin did not compile cleanly/u
  );
  assert.match(
    compiled.stdout,
    /A6 \| .* \*\*NOT CAUGHT\*\* \| negative twin compiled/u
  );
}, 35_000);
