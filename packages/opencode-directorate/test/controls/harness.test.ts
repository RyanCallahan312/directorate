import { onTestFinished, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("controls reject renamed, missing, and duplicate registrations and clean up after every run", () => {
  const root = mkdtempSync(path.join(tmpdir(), "controls-test-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));

  const pkg = path.join(root, "packages", "opencode-directorate");
  const folder = path.join(pkg, "test", "controls");
  mkdirSync(folder, { recursive: true });
  symlinkSync(
    fileURLToPath(new URL("../../node_modules", import.meta.url)),
    path.join(pkg, "node_modules")
  );

  for (const name of ["run.ts", "reporter.ts", "../changed.ts"]) {
    copyFileSync(new URL(name, import.meta.url), path.join(folder, name));
  }

  // The fixture uses real bun test runs, without running the production controls.
  writeFileSync(path.join(pkg, "package.json"), '{"type":"module"}\n');
  writeFileSync(path.join(pkg, "mode.ts"), 'export const mode = "clean";\n');
  const catalogFile = path.join(folder, "catalog.ts");

  writeFileSync(
    catalogFile,
    `
    const control = (id, mode, guards, flags) => ({
      id, tier: "contract", rule: id, mutation: mode, guards, ...flags,
      edits: [{ file: "mode.ts", find: '"clean"', replace: JSON.stringify(mode) }]
    });
    const guard = { file: "test/a.test.ts", title: "suite & witness exact (guard)" };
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
      control("A13", "stderr", [guard])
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
        if (mode === "stderr") process.stderr.write("unexpected guard error\\n");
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

  const scratch = path.join(root, "scratch");
  mkdirSync(scratch);

  const run = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      ["test/controls/run.ts", "--jobs", "1", ...args],
      {
        cwd: pkg,
        encoding: "utf-8",
        env: { ...process.env, TMPDIR: scratch },
        timeout: 30_000,
      }
    );

    assert.deepEqual(readdirSync(scratch), [], result.stderr);
    assert.equal(existsSync(path.join(folder, "RESULTS.md")), false);

    return result;
  };

  const strict = run("--ci");
  assert.equal(strict.status, 1, strict.stderr);
  assert.match(
    strict.stderr,
    /10 controls, 9 failing, baseline green/u,
    strict.stdout
  );

  assert.match(strict.stdout, /10 controls, 9 failing, baseline green, \d+ s/u);
  assert.match(
    strict.stdout,
    /A1 \| .*`test\/a\.test\.ts`.*`test\/b\.test\.ts`.*\*\*caught\*\* \| Failure: fixture assertion .* \| `fixture-token`/u
  );
  assert.match(strict.stdout, /A2 \| .*\*\*harness failure\*\* \| .*skipped/u);
  assert.match(
    strict.stdout,
    /A3 \| .*\*\*harness failure\*\* \| guard timed out/u
  );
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
    /A13 \| .*\*\*harness failure\*\* \| .*unexpected stderr: unexpected guard error/u
  );
  assert.equal(run("--ci", "--only", "A1").status, 2);

  // Duplicate IDs are rejected even outside the selection.
  {
    const catalog = readFileSync(catalogFile, "utf-8");

    try {
      writeFileSync(catalogFile, `${catalog}\ncontrols.push(controls[1]);\n`);

      for (const args of [
        ["--applies", "--only", "A1"],
        ["--ci"],
        ["--only", "A1"],
      ]) {
        const duplicate = run(...args);
        assert.equal(duplicate.status, 2, duplicate.stderr);
        assert.equal(duplicate.stderr, "duplicate control id: A2\n");
        assert.equal(duplicate.stdout, "");
      }
    } finally {
      writeFileSync(catalogFile, catalog);
    }
  }

  // Absent runtime guards cannot catch a control.
  {
    const catalog = readFileSync(catalogFile, "utf-8");

    try {
      const clean = run("--only", "A1");
      assert.equal(clean.status, 0, clean.stderr);
      assert.match(clean.stderr, /1 controls, 0 failing, baseline green/u);

      writeFileSync(
        catalogFile,
        `${catalog}
        controls.splice(1, controls.length - 1,
          control("A15", "failure", [], { knownGap: "cannot waive missing pins" }),
          control("A16", "failure", [{ ...guard, file: "test/nonexistent.test.ts" }]),
          control("A17", "failure", [{ ...guard, title: "unregistered title" }]),
          control("A18", "failure", [{ ...guard, title: "" }])
        );
        `
      );

      const applies = run("--applies");
      assert.equal(applies.status, 1, applies.stderr);
      assert.match(applies.stdout, /5 controls checked, 4 failing/u);
      assert.match(applies.stderr, /no guarding test is named: A15/u);
      assert.match(applies.stderr, /missing guard file: A16/u);
      assert.match(
        applies.stderr,
        /A17 test\/a\.test\.ts: "unregistered title" missing/u
      );
      assert.match(applies.stderr, /missing guard title: A18/u);

      for (const args of [["--ci"], ["--only", "A1,A15,A16,A17,A18"]]) {
        const absent = run(...args);
        assert.equal(absent.status, 1, absent.stderr);
        assert.match(absent.stdout, /A1 \| .*\*\*caught\*\*/u);
        assert.match(
          absent.stdout,
          /A15 \| .*\*\*harness failure\*\* \| no guarding test is named/u
        );
        assert.match(
          absent.stdout,
          /A16 \| .*\*\*harness failure\*\* \| missing guard file/u
        );
        assert.match(
          absent.stdout,
          /A17 \| .*\*\*harness failure\*\* \| .*"unregistered title" missing/u
        );
        assert.match(
          absent.stdout,
          /A18 \| .*\*\*harness failure\*\* \| missing guard title/u
        );
      }
    } finally {
      writeFileSync(catalogFile, catalog);
    }
  }

  writeFileSync(
    path.join(pkg, "test", "a.test.ts"),
    guardFile.replace(
      'if (mode !== "clean") throw',
      'if (mode === "clean") process.stdout.write("tests 1\\n");\n      if (mode !== "clean") throw'
    )
  );
  const adHoc = run("--only", "A12,A13");
  assert.equal(adHoc.status, 1, adHoc.stderr);
  assert.match(adHoc.stderr, /2 controls, 2 failing, baseline red/u);
  assert.match(adHoc.stdout, /Baseline: .*tests 1/u);
  assert.doesNotMatch(adHoc.stdout, /\*\*caught\b/u);

  // applies runs the pristine generated registrations, not a source scan or the mutants.
  {
    const file = path.join(pkg, "mode.ts");
    const before = readFileSync(file, "utf-8");
    const guard = path.join(pkg, "test", "a.test.ts");
    const applies = () => run("--applies", "--only", "A1");

    writeFileSync(guard, guardFile);
    const clean = applies();
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(clean.stdout, "1 controls checked, 0 failing\n");
    assert.equal(readFileSync(file, "utf-8"), before);

    for (const [source, detail] of [
      [
        guardFile.replace('["exact",', '["renamed",'),
        /"suite & witness exact \(guard\)" missing/u,
      ],
      [
        guardFile.replace('if (mode !== "missing")', "if (false)"),
        /"suite & witness exact \(guard\)" missing/u,
      ],
      [
        guardFile.replace('if (mode === "duplicate") test', "test"),
        /"suite & witness exact \(guard\)" duplicate: 2 results/u,
      ],
      [
        guardFile.replace('mode === "skip" ? test.skip : test', "test.skip"),
        /"suite & witness exact \(guard\)" skipped/u,
      ],
    ] as const) {
      writeFileSync(guard, source);
      const invalid = applies();
      assert.equal(invalid.status, 1, invalid.stderr);
      assert.equal(invalid.stdout, "1 controls checked, 1 failing\n");
      assert.match(invalid.stderr, detail);
    }

    writeFileSync(guard, guardFile);

    writeFileSync(file, before.repeat(2));
    const ambiguous = applies();
    assert.equal(ambiguous.status, 1);
    assert.match(ambiguous.stderr, /matched 2 times, expected once/u);

    writeFileSync(file, "");
    const missing = applies();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /matched 0 times, expected once/u);
  }

  // compile controls require a clean twin and exactly the pinned diagnostic.
  {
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

    writeFileSync(
      path.join(folder, "catalog.ts"),
      `
      const control = (id, compile) => ({
         id, tier: "contract", rule: id, mutation: id, edits: [], guards: [],
         compile: { code: 18048, operation: ${JSON.stringify(operation)}, positive: ${JSON.stringify(positive)}, negative: ${JSON.stringify(negative)}, ...compile }
      });
      export const controls = [
        control("A1", {}),
        control("A2", { code: 2322 }),
         control("A3", { negative: ${JSON.stringify(`${fixtures}/wrong-operation.ts.txt`)} }),
        control("A4", { negative: ${JSON.stringify(`${fixtures}/extra-error.ts.txt`)} }),
         control("A5", { positive: ${JSON.stringify(`${fixtures}/extra-error.ts.txt`)} }),
        control("A6", { negative: ${JSON.stringify(`${fixtures}/no-error.ts.txt`)} })
      ];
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

    const pins = run("--applies");
    assert.equal(pins.status, 0, pins.stderr);

    const compiled = run("--ci");
    assert.equal(compiled.status, 1, compiled.stderr);
    assert.match(compiled.stderr, /6 controls, 5 failing, baseline red/u);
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
      /A4 \| .* \*\*harness failure\*\* \| expected only TS18048.*error TS2322/u
    );
    assert.match(
      compiled.stdout,
      /A5 \| .* \*\*harness failure\*\* \| positive twin did not compile cleanly/u
    );
    assert.match(
      compiled.stdout,
      /A6 \| .* \*\*NOT CAUGHT\*\* \| negative twin compiled/u
    );
  }
});
