import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { watch } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("strict CI keeps exact evidence and never exceeds one live child with --jobs 1", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "controls-test-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));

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

  mkdirSync(path.join(pkg, "test", "ci"));
  copyFileSync(
    new URL("../ci/node-diagnostic.ts", import.meta.url),
    path.join(pkg, "test", "ci", "node-diagnostic.ts")
  );

  // The fixture uses real node:test events, without running the production controls.
  writeFileSync(path.join(pkg, "package.json"), '{"type":"module"}\n');
  writeFileSync(path.join(pkg, "mode.ts"), 'export const mode = "clean";\n');
  writeFileSync(path.join(folder, "RESULTS.md"), "unchanged\n");
  const catalogFile = path.join(folder, "catalog.ts");

  writeFileSync(
    catalogFile,
    `
    const control = (id, mode, guards, flags) => ({
      id, rule: id, mutation: mode, guards, ...flags,
      edits: [{ file: "mode.ts", find: '"clean"', replace: JSON.stringify(mode) }]
    });
    const guard = { file: "test/a.test.ts", title: "exact (guard)" };
    export const controls = [
      control("A1", "failure", [guard, { ...guard, file: "test/b.test.ts" }]),
      control("A2", "skip", [guard]),
      control("A3", "timeout", [guard]),
      control("A4", "failure", [guard], { knownGap: "still recorded" }),
      control("A5", "duplicate", [guard]),
      control("A6", "missing", [guard]),
      control("A7", "wall timeout", [guard], { timeoutMs: 1 }),
      control("A8", "hook", [guard]),
      control("A9", "runner", [guard]),
      control("A10", "incomplete", [guard]),
      control("A11", "diagnostic", [guard]),
      control("A12", "stdout", [guard]),
      control("A13", "stderr", [guard]),
      control("A14", "nested timeout", [guard])
    ];
  `
  );

  const guardFile = `
    import { beforeEach, test } from "node:test";
    import { mode } from "../mode.ts";
    const title = "exact (guard)";
    if (mode === "runner") throw new Error("module initialization failed");
    if (mode === "incomplete") {
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk, ...args) =>
        chunk.toString().includes('"controlsReportComplete"') || write(chunk, ...args);
    }
    beforeEach(() => {
      if (mode === "hook") throw new Error("fixture hook failed");
    });
    if (mode !== "missing") test(title, { timeout: mode === "nested timeout" ? 1000 : 20, skip: mode === "skip" }, async (t) => {
      if (mode === "timeout") await new Promise((resolve) => setTimeout(resolve, 100));
      if (mode === "wall timeout") await new Promise(() => setInterval(() => {}, 1000));
      if (mode === "diagnostic") t.diagnostic("unexpected guard report");
      if (mode === "stdout") process.stdout.write("unexpected guard output\\n");
      if (mode === "stderr") process.stderr.write("unexpected guard error\\n");
      if (mode === "nested timeout") {
        await t.test("nested", { timeout: 20 }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
        });
      }
      if (mode !== "clean") throw new Error(
        'Failure: fixture assertion\\nreplay: check(arbitrary, property, { replay: "fixture-token" })'
      );
    });
    if (mode === "duplicate") test(title, () => {});
  `;

  writeFileSync(path.join(pkg, "test", "a.test.ts"), guardFile);
  writeFileSync(path.join(pkg, "test", "b.test.ts"), guardFile);

  const preload = path.join(root, "assert-slots.cjs");
  writeFileSync(
    preload,
    `
    const assert = require("node:assert/strict");
    const children = require("node:child_process");
    const { appendFileSync, existsSync } = require("node:fs");
    const spawn = children.spawn;
    let live = 0;
    children.spawn = (...args) => {
      assert.equal(++live, 1, "more than one live test subprocess");
      const child = spawn(...args);
      const trace = process.env.CONTROL_TEST_TRACE;
      if (trace) appendFileSync(trace, "spawn\\n");
      child.once("close", () => {
        live--;
        if (trace) {
          assert.ok(existsSync(args[2].cwd), "scratch removed before close");
          appendFileSync(trace, "close\\n");
        }
      });
      return child;
    };
    require("node:module").syncBuiltinESMExports();
  `
  );

  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ["--require", preload, "test/controls/run.ts", "--jobs", "1", ...args],
      {
        cwd: pkg,
        encoding: "utf-8",
        timeout: 30_000,
      }
    );

  const strict = run("--ci");
  assert.equal(strict.status, 1, strict.stderr);
  assert.match(
    strict.stderr,
    /14 controls, 13 failing, baseline green/u,
    strict.stdout
  );

  assert.match(
    strict.stdout,
    /14 controls, 13 failing, baseline green, \d+ s/u
  );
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
    /A8 \| .*\*\*harness failure\*\* \| .*fixture hook failed/u
  );
  assert.match(
    strict.stdout,
    /A9 \| .*\*\*harness failure\*\* \| .*module initialization failed/u
  );
  assert.match(
    strict.stdout,
    /A10 \| .*\*\*harness failure\*\* \| .*reporter did not finish/u
  );
  assert.match(
    strict.stdout,
    /A11 \| .*\*\*harness failure\*\* \| .*unexpected guard report/u
  );
  assert.match(
    strict.stdout,
    /A12 \| .*\*\*harness failure\*\* \| .*unexpected stdout: unexpected guard output/u
  );
  assert.match(
    strict.stdout,
    /A13 \| .*\*\*harness failure\*\* \| .*unexpected stderr: unexpected guard error/u
  );
  assert.match(
    strict.stdout,
    /A14 \| .*\*\*harness failure\*\* \| guard timed out/u
  );
  assert.equal(
    readFileSync(path.join(folder, "RESULTS.md"), "utf-8"),
    "unchanged\n"
  );

  const survey = run(
    "--survey",
    "test/a.test.ts,test/b.test.ts",
    "--only",
    "A1"
  );

  assert.equal(survey.status, 0, survey.stderr);
  assert.match(survey.stdout, /A1 test\/a\.test\.ts: 1\/1 fail/u);
  assert.match(survey.stdout, /A1 test\/b\.test\.ts: 1\/1 fail/u);
  assert.equal(run("--ci", "--only", "A1").status, 2);

  await t.test(
    "duplicate IDs are rejected even outside the selection",
    (caseTest) => {
      const catalog = readFileSync(catalogFile, "utf-8");
      caseTest.after(() => writeFileSync(catalogFile, catalog));

      writeFileSync(catalogFile, `${catalog}\ncontrols.push(controls[1]);\n`);

      for (const args of [
        ["--applies", "--only", "A1"],
        ["--ci"],
        ["--only", "A1"],
        ["--only", "A1", "--survey", "test/a.test.ts"],
      ]) {
        const duplicate = run(...args);
        assert.equal(duplicate.status, 2, duplicate.stderr);
        assert.equal(duplicate.stderr, "duplicate control id: A2\n");
        assert.equal(duplicate.stdout, "");
      }
    }
  );

  await t.test("absent runtime guards cannot catch a control", (caseTest) => {
    const catalog = readFileSync(catalogFile, "utf-8");
    caseTest.after(() => writeFileSync(catalogFile, catalog));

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
    assert.match(applies.stdout, /5 controls checked, 3 failing/u);
    assert.match(applies.stderr, /no guarding test is named: A15/u);
    assert.match(applies.stderr, /missing guard file: A16/u);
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

    const discover = run("--only", "A15", "--survey", "test/a.test.ts");
    assert.equal(discover.status, 0, discover.stderr);
    assert.match(discover.stdout, /A15 test\/a\.test\.ts: 1\/1 fail/u);
  });

  writeFileSync(
    path.join(pkg, "test", "a.test.ts"),
    guardFile.replace(
      'if (mode !== "clean") throw',
      'if (mode === "clean") t.diagnostic("tests 1");\n      if (mode !== "clean") throw'
    )
  );
  const adHoc = run("--only", "A11,A14");
  assert.equal(adHoc.status, 1, adHoc.stderr);
  assert.match(adHoc.stderr, /2 controls, 2 failing, baseline red/u);
  assert.match(adHoc.stdout, /Baseline: .*tests 1/u);
  assert.doesNotMatch(adHoc.stdout, /\*\*caught\b/u);

  const checkSignal = (signal: "SIGINT" | "SIGTERM", code: number) =>
    t.test(
      `${signal} kills the active guard group before removing scratch`,
      async (signalTest) => {
        const runRoot = path.join(root, signal);
        const trace = path.join(runRoot, "trace");
        const readyFile = path.join(runRoot, "ready");
        const scratch = path.join(runRoot, "scratch");
        mkdirSync(scratch, { recursive: true });

        const guard = `
        import { spawn } from "node:child_process";
        import { test } from "node:test";
        test("exact (guard)", () => {
          spawn(process.execPath, ["-e", ${JSON.stringify(`
            const { renameSync, writeFileSync } = require("node:fs");
            writeFileSync(${JSON.stringify(`${readyFile}.tmp`)}, [process.ppid, process.pid].join(" "));
            renameSync(${JSON.stringify(`${readyFile}.tmp`)}, ${JSON.stringify(readyFile)});
            setInterval(() => {}, 1000);
          `)}], { stdio: "inherit" });
        });
      `;

        writeFileSync(path.join(pkg, "test", "a.test.ts"), guard);
        writeFileSync(path.join(pkg, "test", "b.test.ts"), guard);

        const ready = (async () => {
          for await (const { filename } of watch(runRoot, {
            signal: AbortSignal.timeout(10_000),
          })) {
            if (filename === "ready") {
              return readFileSync(readyFile, "utf-8").split(" ").map(Number);
            }
          }

          throw new Error("guard did not start");
        })();

        const child = spawn(
          process.execPath,
          [
            "--require",
            preload,
            "test/controls/run.ts",
            "--jobs",
            "1",
            "--only",
            "A1",
            "--keep",
          ],
          {
            cwd: pkg,
            env: { ...process.env, CONTROL_TEST_TRACE: trace, TMPDIR: scratch },
            stdio: "ignore",
          }
        );

        let guardGroup: number | undefined;
        signalTest.after(() => {
          child.kill("SIGKILL");

          if (guardGroup !== undefined) {
            try {
              process.kill(-guardGroup, "SIGKILL");
            } catch (error) {
              if (
                !(
                  error instanceof Error &&
                  "code" in error &&
                  error.code === "ESRCH"
                )
              ) {
                throw error;
              }
            }
          }
        });

        const [guardPid, grandchildPid] = await ready;

        assert.ok(guardPid && grandchildPid);
        guardGroup = guardPid;

        const closed = once(child, "close", {
          signal: AbortSignal.timeout(10_000),
        });

        assert.ok(child.kill(signal));
        assert.deepEqual(await closed, [code, null]);
        assert.equal(readFileSync(trace, "utf-8"), "spawn\nclose\n");
        assert.deepEqual(readdirSync(scratch), []);

        const statuses = spawnSync(
          "ps",
          ["-o", "stat=", "-p", `${guardPid},${grandchildPid}`],
          { encoding: "utf-8" }
        );

        assert.ifError(statuses.error);
        assert.deepEqual(
          statuses.stdout
            .trim()
            .split(/\s+/u)
            .filter((status) => status && !status.startsWith("Z")),
          []
        );
        guardGroup = undefined;
      }
    );

  await checkSignal("SIGINT", 130);
  await checkSignal("SIGTERM", 143);

  await t.test(
    "applies checks exact pins without creating scratch or launching guards",
    () => {
      const file = path.join(pkg, "mode.ts");
      const before = readFileSync(file, "utf-8");
      const scratch = path.join(root, "not-created");

      const applies = () =>
        spawnSync(
          process.execPath,
          ["test/controls/run.ts", "--applies", "--only", "A1"],
          {
            cwd: pkg,
            encoding: "utf-8",
            env: { ...process.env, TMPDIR: scratch },
            timeout: 30_000,
          }
        );

      const clean = applies();
      assert.equal(clean.status, 0, clean.stderr);
      assert.equal(clean.stdout, "1 controls checked, 0 failing\n");
      assert.equal(readFileSync(file, "utf-8"), before);

      writeFileSync(file, before.repeat(2));
      const ambiguous = applies();
      assert.equal(ambiguous.status, 1);
      assert.match(ambiguous.stderr, /matched 2 times, expected once/u);

      writeFileSync(file, "");
      const missing = applies();
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /matched 0 times, expected once/u);
    }
  );

  await t.test(
    "compile controls require a clean twin and exactly the pinned diagnostic",
    () => {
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
      const checked = "export const count: number = 30;\n";
      const rejected = `export const checks = (value: { count?: number }) => value.count.toFixed();\n`;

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
        id, rule: id, mutation: id, edits: [], guards: [],
        compile: { code: 18048, line: 1, positive: ${JSON.stringify(positive)}, negative: ${JSON.stringify(negative)}, ...compile }
      });
      export const controls = [
        control("A1", {}),
        control("A2", { code: 2322 }),
        control("A3", { line: 2, negative: ${JSON.stringify(`${fixtures}/wrong-line.ts.txt`)} }),
        control("A4", { negative: ${JSON.stringify(`${fixtures}/extra-error.ts.txt`)} }),
        control("A5", { positive: ${JSON.stringify(negative)}, negative: ${JSON.stringify(positive)} }),
        control("A6", { negative: ${JSON.stringify(`${fixtures}/no-error.ts.txt`)} })
      ];
      `
      );
      writeFileSync(
        path.join(pkg, fixtures, "wrong-line.ts.txt"),
        `${rejected}\n${checked}`
      );
      writeFileSync(
        path.join(pkg, fixtures, "extra-error.ts.txt"),
        `${rejected}${checked.replace("30", "false")}`
      );
      writeFileSync(path.join(pkg, fixtures, "no-error.ts.txt"), checked);

      assert.equal(run("--applies").status, 0);

      const compiled = run("--ci");
      assert.equal(compiled.status, 1, compiled.stderr);
      assert.match(compiled.stderr, /6 controls, 5 failing, baseline red/u);
      assert.match(
        compiled.stdout,
        /A1 \| .* \*\*caught\*\* \| TS18048 at .*negative\.ts:1/u
      );
      assert.match(
        compiled.stdout,
        /A2 \| .* \*\*harness failure\*\* \| expected only TS2322/u
      );
      assert.match(
        compiled.stdout,
        /A3 \| .* \*\*harness failure\*\* \| expected only TS18048 at .*wrong-line\.ts:2/u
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
      assert.equal(
        readFileSync(path.join(folder, "RESULTS.md"), "utf-8"),
        "unchanged\n"
      );
    }
  );
});
