import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  captureSatelliteOutput,
  cleanSatelliteTap,
  dispatchFile,
  dispatchPairMarker,
  dispatchTitle,
} from "../packages/opencode-directorate/test/ci/dispatch.ts";
import { allBunTestsPassed, cleanBunOutput } from "./ci-bun-test.ts";

test("the Node CI reporter hides only its footer and fails on real diagnostics", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "directorate-test-reporter-"));
  t.after(() => rmSync(dir, { recursive: true }));

  const file = path.join(dir, "probe.mjs");
  const reporter = fileURLToPath(new URL("ci-reporter.ts", import.meta.url));

  const run = (body: string, ...args: string[]) => {
    writeFileSync(
      file,
      `import { test } from "node:test";\ntest("probe", (t) => { ${body} });\n`
    );

    return spawnSync(
      process.execPath,
      ["--test", `--test-reporter=${reporter}`, ...args, file],
      {
        encoding: "utf-8",
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
        timeout: 10_000,
      }
    );
  };

  const clean = run("");
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(
    clean.stdout,
    "1 tests: 1 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo\n"
  );

  for (const body of [
    't.diagnostic("unexpected report")',
    'process.stdout.write("unexpected report\\n")',
    'process.stderr.write("unexpected report\\n")',
  ]) {
    const dirty = run(body);
    assert.equal(dirty.status, 1, dirty.stderr);
    assert.match(dirty.stdout, /probe\.mjs: unexpected report/u);
  }

  const global = run(
    'setImmediate(() => { throw new Error("late report"); })',
    "--test-isolation=none"
  );

  assert.equal(global.status, 1, global.stderr);
  assert.match(global.stdout, /node:test: Error: Test .* late report/u);
});

test("CI requires Bun's suite report to prove nonzero tests and zero failures or skips", () => {
  assert.ok(
    allBunTestsPassed('<testsuites tests="2" failures="0" skipped="0">')
  );
  assert.ok(
    !allBunTestsPassed('<testsuites tests="0" failures="0" skipped="0">')
  );
  assert.ok(
    !allBunTestsPassed('<testsuites tests="2" failures="1" skipped="0">')
  );
  assert.ok(
    !allBunTestsPassed('<testsuites tests="2" failures="0" skipped="1">')
  );
  assert.ok(
    allBunTestsPassed(
      '<testsuites tests="2" failures="0" skipped="0" errors="0">'
    )
  );
  assert.ok(
    !allBunTestsPassed(
      '<testsuites tests="2" failures="0" skipped="0" errors="1">'
    )
  );
  assert.ok(!allBunTestsPassed("2 pass"));
});

test("Bun output accepts version and timer variations but no extra bytes", () => {
  const stdout = "bun test v1.4.0-canary.1+build (abcdef12)\n";
  const totals = { assertions: "1", tests: "1" };

  for (const time of ["9.125ms", "1.25s"]) {
    const stderr = `\n 1 pass\n 0 fail\n 1 expect() calls\nRan 1 test across 1 file. [${time}]\n`;

    assert.ok(cleanBunOutput(stdout, stderr, totals));
    assert.ok(!cleanBunOutput(`${stdout}\n`, stderr, totals));
    assert.ok(!cleanBunOutput(stdout, `${stderr}\n`, totals));
    assert.ok(!cleanBunOutput(stdout, stderr, { ...totals, assertions: "2" }));
  }
});

test("the Bun CI CLI accepts only a passing suite with clean runner output", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "directorate-bun-reporter-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const cli = fileURLToPath(new URL("ci-bun-test.ts", import.meta.url));

  const run = (...bodies: string[]) => {
    const files = bodies.map((body, index) => {
      const file = path.join(dir, `probe-${index}.test.ts`);

      writeFileSync(
        file,
        `import { expect, test } from "bun:test";\n${body}\n`
      );

      return file;
    });

    return spawnSync(process.execPath, [cli, ...files], {
      cwd: dir,
      encoding: "utf-8",
      // Bun agent mode already hides passing progress, masking regressions here.
      env: {
        ...process.env,
        AGENT: "0",
        CI: "1",
        FORCE_COLOR: "1",
        NO_COLOR: "1",
      },
      timeout: 10_000,
    });
  };

  const clean = run('test("clean", () => {});');
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /^bun test v/u);
  assert.match(clean.stderr, /\nRan 1 test across 1 file\. \[/u);

  const singleAssertion = run(
    'test("one assertion", () => expect(1).toBe(1));'
  );

  assert.equal(singleAssertion.status, 0, singleAssertion.stderr);
  assert.match(singleAssertion.stderr, /\n 1 expect\(\) calls\n/u);

  const many = run(
    'for (let i = 0; i < 13; i++) test("pass " + i, () => expect(i).toBe(i));',
    'test("another file", () => {});'
  );

  assert.equal(many.status, 0, many.stderr);
  assert.match(
    many.stderr,
    /\n 13 expect\(\) calls\nRan 14 tests across 2 files\. \[\d+(?:\.\d+)?m?s\]\n$/u
  );

  for (const [body, stream] of [
    ['console.warn("unexpected smoke diagnostic")', "stderr"],
    ['console.log("unexpected smoke diagnostic")', "stdout"],
  ] as const) {
    const dirty = run(`test("dirty", () => ${body});`);
    assert.equal(dirty.status, 1, dirty.stderr);
    assert.match(dirty[stream], /unexpected smoke diagnostic/u);
    assert.match(dirty.stderr, /Bun emitted unexpected stdout or stderr/u);
  }

  const skipped = run('test.skip("skip", () => {});');
  assert.equal(skipped.status, 1, skipped.stderr);
  assert.match(skipped.stderr, /skipped="1"/u);

  const failed = run(
    'test("fails", () => { throw new Error("test failure"); });'
  );

  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /^error: test failure$/mu);

  const empty = run("");
  assert.equal(empty.status, 1, empty.stderr);
  assert.match(empty.stderr, /did not report any passing tests/u);
});

test("the dispatch satellite must report one complete test without diagnostics", () => {
  const passed = `TAP version 13
# Subtest: ${dispatchTitle}
ok 1 - ${dispatchTitle}
  ---
  duration_ms: 2.5
  type: 'test'
  ...
1..1
# tests 1
# suites 0
# pass 1
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 3
`;

  assert.ok(cleanSatelliteTap(passed));
  assert.ok(!cleanSatelliteTap(`${passed}unexpected output\n`));
  assert.ok(!cleanSatelliteTap(passed.replace("# fail 0", "# fail 1")));
  assert.ok(!cleanSatelliteTap(passed.replace("# pass 1", "# pass 0")));
  assert.ok(!cleanSatelliteTap(passed.split("1..1")[0] ?? ""));
});

test("satellite output retains its bounded prefix and flags excess bytes", () => {
  const output = captureSatelliteOutput();
  const prefix = "a".repeat(32 * 1024);

  output.append(Buffer.from(prefix));
  assert.deepEqual(output.read(), { overflow: false, text: prefix });
  output.append(Buffer.from("excess output"));
  assert.deepEqual(output.read(), { overflow: true, text: prefix });
});

test("a second check in the generated dispatch test still checks odd slots", (t) => {
  const marker = path.join(
    mkdtempSync(path.join(tmpdir(), "directorate-test-pair-")),
    dispatchPairMarker
  );

  t.after(() => rmSync(path.dirname(marker), { recursive: true }));
  writeFileSync(marker, "");

  const effect = pathToFileURL(createRequire(dispatchFile).resolve("effect"));

  // Wrap the check import without changing the protected test or running its full case budget.
  const setup = `
    import {registerHooks} from "node:module";
    registerHooks({resolve(specifier, context, next) {
      const found = next(specifier, context);
      if (specifier !== "./property.ts" || context.parentURL !== ${JSON.stringify(dispatchFile.href)}) return found;
      const code = \`
        import {check as original} from "\${found.url}";
        import {Effect} from ${JSON.stringify(effect.href)};
        export const check = (arbitrary, predicate, options) => {
          const first = original(arbitrary, predicate, {...options, runs: 2});
          if (process.send) return first;
          return first.pipe(Effect.flatMap(() => {
            let index = 0;
            return original(arbitrary, () => {
              if (index++ === 1) throw new Error("second check reached the odd slot");
              return true;
            }, {...options, runs: 2});
          }));
        };
      \`;
      return {shortCircuit:true, url: "data:text/javascript," + encodeURIComponent(code)};
    }});
  `;

  const result = spawnSync(
    process.execPath,
    [
      `--env-file=${marker}`,
      "--test",
      "--test-reporter=tap",
      "--test-timeout=60000",
      `--test-name-pattern=^${dispatchTitle}$`,
      fileURLToPath(dispatchFile),
    ],
    {
      encoding: "utf-8",
      env: {
        ...process.env,
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(setup)}`,
        NODE_TEST_CONTEXT: undefined,
      },
      timeout: 10_000,
    }
  );

  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stdout,
    /^ {2}error: 'second check reached the odd slot'$/mu
  );
  assert.doesNotMatch(result.stdout, /Dispatch pair evidence/u);
});
