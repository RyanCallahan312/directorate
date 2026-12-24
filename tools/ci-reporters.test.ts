import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateBunTest } from "../packages/opencode-directorate/test/ci/run.ts";
import { validateNodeTest, validateToolTestCoverage } from "./test-tools.ts";

const banner = "bun test v1.4.0-canary.1+build (abcdef12)\n";

const run = async (command: string[], cwd: string, env = process.env) => {
  const child = Bun.spawn(command, {
    cwd,
    env,
    stderr: "pipe",
    stdin: "ignore",
    stdout: "pipe",
    timeout: 30_000,
  });

  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  return { status, stdout, stderr };
};

test.concurrent("tool test coverage rejects unassigned siblings in both directories", () => {
  const directory = mkdtempSync(
    path.join(tmpdir(), "directorate-tool-coverage-")
  );

  const scripts = ".agents/skills/model-based-testing/scripts";

  try {
    mkdirSync(path.join(directory, "tools"));
    mkdirSync(path.join(directory, scripts), { recursive: true });
    writeFileSync(path.join(directory, "tools/revision.test.ts"), "");
    writeFileSync(
      path.join(directory, scripts, "coverage-branches.test.mjs"),
      ""
    );
    validateToolTestCoverage(directory);

    writeFileSync(path.join(directory, "tools/new.test.ts"), "");
    writeFileSync(path.join(directory, scripts, "new.test.mjs"), "");
    assert.throws(
      () => {
        validateToolTestCoverage(directory);
      },
      {
        message: `tools/test-tools.ts has no jobs for: ${scripts}/new.test.mjs, tools/new.test.ts`,
      }
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test.concurrent("Bun output accepts version and timer variations but no extra bytes", () => {
  const junit =
    '<testsuites tests="1" assertions="1" failures="0" skipped="0">';

  for (const time of ["9.125ms", "1.25s"]) {
    const stderr = `\n 1 pass\n 0 fail\n 1 expect() calls\nRan 1 test across 1 file. [${time}]\n`;

    assert.deepEqual(validateBunTest(banner, stderr, junit, false), {
      failure: undefined,
      passed: 1,
    });
    assert.ok(
      Boolean(validateBunTest(`${banner}\n`, stderr, junit, false).failure)
    );
    assert.ok(
      Boolean(validateBunTest(banner, `${stderr}\n`, junit, false).failure)
    );
    assert.ok(
      Boolean(
        validateBunTest(
          banner,
          stderr,
          junit.replace('assertions="1"', 'assertions="2"'),
          false
        ).failure
      )
    );
    assert.ok(
      Boolean(
        validateBunTest(
          banner,
          stderr,
          junit.replace('failures="0"', 'failures="1"'),
          false
        ).failure
      )
    );
    assert.ok(
      Boolean(
        validateBunTest(
          banner,
          stderr,
          junit.replace(">", ' errors="1">'),
          false
        ).failure
      )
    );
  }
});

test.concurrent("Bun accepts only explicitly filtered or named platform skips", () => {
  const junit = `<testsuites tests="2" assertions="0" failures="0" skipped="1">
    <testcase name="platform skip" file="/suite.test.ts" assertions="0">
      <skipped />
    </testcase>`;

  const filtered =
    "\n 1 pass\n 1 filtered out\n 0 fail\nRan 1 test across 1 file. [1ms]\n";

  const skipped =
    "\n 1 pass\n 1 skip\n 0 fail\nRan 2 tests across 1 file. [1ms]\n";

  const allowance = { files: ["/suite.test.ts"], name: "platform skip" };

  assert.equal(validateBunTest(banner, filtered, junit, true).passed, 1);
  assert.ok(Boolean(validateBunTest(banner, filtered, junit, false).failure));
  assert.ok(Boolean(validateBunTest(banner, skipped, junit, true).failure));
  assert.equal(
    validateBunTest(banner, skipped, junit, false, [allowance]).passed,
    1
  );
  assert.ok(
    Boolean(
      validateBunTest(banner, skipped, junit, false, [
        { ...allowance, files: ["/other.test.ts"] },
      ]).failure
    )
  );
});

describe("validateNodeTest", () => {
  const tap = `TAP version 13
# Subtest: pass
ok 1 - pass
  ---
  duration_ms: 0.12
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
# duration_ms 5
`;

  const badSummary = "Node suite did not report a clean, non-empty pass.";
  const badOutput = "Node emitted unexpected TAP output.";

  const noTests = `TAP version 13
1..0
# tests 0
# suites 0
# pass 0
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 5
`;

  for (const [name, code, stdout, stderr, expected] of [
    ["one passing test", 0, tap, "", undefined],
    ["nonzero exit", 1, "", "", "exit 1"],
    [
      "stderr",
      0,
      tap,
      "unexpected diagnostic\n",
      "Node emitted unexpected stderr.",
    ],
    ["empty output", 0, "", "", badSummary],
    ["zero tests", 0, noTests, "", badSummary],
    ["failure", 0, tap.replace("# fail 0", "# fail 1"), "", badSummary],
    [
      "cancellation",
      0,
      tap.replace("# cancelled 0", "# cancelled 1"),
      "",
      badSummary,
    ],
    ["skip", 0, tap.replace("# skipped 0", "# skipped 1"), "", badSummary],
    ["todo", 0, tap.replace("# todo 0", "# todo 1"), "", badSummary],
    ["bad banner", 0, tap.replace("version 13", "version 12"), "", badOutput],
    [
      "logged diagnostic",
      0,
      tap.replace("# Subtest:", "# unexpected diagnostic\n# Subtest:"),
      "",
      badOutput,
    ],
    [
      "warning",
      0,
      tap.replace(
        "# Subtest:",
        "# (node:1) Warning: unexpected diagnostic\n# Subtest:"
      ),
      "",
      badOutput,
    ],
    ["extra line after the summary", 0, `${tap}\n`, "", badSummary],
    [
      "missing result",
      0,
      `TAP version 13\n${tap.slice(tap.indexOf("1..1"))}`,
      "",
      badOutput,
    ],
    ["incorrect test index", 0, tap.replace("ok 1", "ok 2"), "", badOutput],
  ] as const) {
    test(name, () => {
      assert.equal(validateNodeTest(code, stdout, stderr), expected);
    });
  }
});

test.concurrent("real Node TAP passes clean output and rejects an exit-zero warning", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "directorate-node-reporter-"));

  const probe = async (name: string, body: string) => {
    const file = path.join(dir, `${name}.test.mjs`);
    writeFileSync(
      file,
      `import { test } from "node:test";\ntest("pass", () => {});\n${body}\n`
    );

    return await run(["node", "--test", "--test-reporter=tap", file], dir);
  };

  try {
    const [clean, warning] = await Promise.all([
      probe("clean", ""),
      probe("warning", 'process.emitWarning("unexpected diagnostic");'),
    ]);

    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.equal(
      validateNodeTest(clean.status, clean.stdout, clean.stderr),
      undefined
    );
    assert.equal(warning.status, 0, warning.stdout + warning.stderr);
    assert.match(warning.stdout, /Warning: unexpected diagnostic/u);
    assert.match(
      validateNodeTest(warning.status, warning.stdout, warning.stderr) ?? "",
      /unexpected TAP output/u
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
}, 60_000);

test.concurrent("the Bun CI CLI passes a clean multi-file suite and forwards a failing assertion", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "directorate-bun-reporter-"));

  try {
    const cli = fileURLToPath(new URL("ci-bun-test.ts", import.meta.url));

    const probe = async (name: string, ...bodies: string[]) => {
      const files = bodies.map((body, index) => {
        const file = path.join(dir, `${name}-${index}.test.ts`);

        writeFileSync(
          file,
          `import { expect, test } from "bun:test";\n${body}\n`
        );

        return file;
      });

      // Bun agent mode already hides passing progress, masking regressions here.
      const env = {
        ...process.env,
        AGENT: "0",
        CI: "1",
        FORCE_COLOR: "1",
        NO_COLOR: "1",
      };

      return await run([process.execPath, cli, ...files], dir, env);
    };

    const [clean, failed] = await Promise.all([
      probe(
        "clean",
        'for (let i = 0; i < 13; i++) test("pass " + i, () => expect(i).toBe(i));',
        'test("another file", () => {});'
      ),
      probe(
        "failure",
        'test("fails", () => { throw new Error("test failure"); });'
      ),
    ]);

    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /^bun test v/u);
    assert.match(
      clean.stderr,
      /\n 13 expect\(\) calls\nRan 14 tests across 2 files\. \[\d+(?:\.\d+)?m?s\]\n$/u
    );

    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /^error: test failure$/mu);
    assert.match(failed.stderr, /bun test exit 1/u);
  } finally {
    rmSync(dir, { recursive: true });
  }
}, 60_000);
