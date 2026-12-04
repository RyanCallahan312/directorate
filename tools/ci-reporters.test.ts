import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { allBunTestsPassed, cleanBunOutput } from "./ci-bun-test.ts";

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

test("the Bun CI CLI accepts only a passing suite with clean runner output", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "directorate-bun-reporter-"));

  try {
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
  } finally {
    rmSync(dir, { recursive: true });
  }
});
