import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Schema, Effect, FileSystem, Layer, Path } from "effect";

import { planRun } from "../run.ts";
import { makeScratchDir, makeTestDir } from "../scratch.ts";
import { testPath } from "./git-path.ts";
import {
  execute,
  platform,
  runBunTests,
  scheduleJobs,
  validateBunTest,
} from "./run.ts";

const pkg = path.resolve(import.meta.dirname, "../..");
const [isolate, ignoreProbe] = process.argv.slice(2);

const withScratch = async (
  prefix: string,
  use: (dir: string) => Promise<void>
) => {
  await Effect.runPromise(
    makeScratchDir(prefix).pipe(
      Effect.flatMap((dir) =>
        Effect.promise(async () => {
          await use(dir);
        })
      ),
      Effect.scoped,
      Effect.provide(NodeFileSystem.layer)
    )
  );
};

const buildRunner = async () => {
  const result = await Bun.build({
    entrypoints: [path.join(pkg, "test/run.ts")],
    minify: true,
    target: "bun",
  });

  assert.equal(result.success, true);
  assert.deepEqual(result.logs, []);
  const [output] = result.outputs;
  assert.ok(output);

  return await output.text();
};

const run = async (
  args: string[],
  { cwd = pkg, env = process.env, timeout = 30_000 } = {},
  command = process.execPath
) => {
  const child = Bun.spawn([command, ...args], {
    cwd,
    env,
    stderr: "pipe",
    stdin: "ignore",
    stdout: "pipe",
    timeout,
  });

  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  return { status, stdout, stderr };
};

const order = async (concurrency: number) => {
  const events: string[] = [];

  await Effect.runPromise(
    scheduleJobs(["first", "second"], concurrency, (job) =>
      Effect.gen(function* recordLifecycle() {
        events.push(`start ${job}`);

        if (job === "first") {
          yield* Effect.yieldNow;
        }

        events.push(`finish ${job}`);
      })
    )
  );

  return events;
};

const filesFor = (args: string[]) =>
  planRun(args).jobs.flatMap(({ job }) => job.files);

if (isolate === undefined) {
  // Reuse the same CLI code in temporary packages without reloading its
  // dependency graph or discovering any unrelated package tests.
  const runner = await buildRunner();

  const installRunner = (root: string) => {
    const folder = path.join(root, "test");
    mkdirSync(folder);
    writeFileSync(path.join(folder, "run.ts"), runner);
  };

  describe("package test selection", () => {
    const crossRelease = [
      "test/wire-compatibility.test.ts",
      "test/restart-upgrade.test.ts",
    ];

    const compiler = [
      "test/architecture-graph.test.ts",
      "test/architecture-policy.test.ts",
      "test/arbitraries-inventory.test.ts",
      "test/machines-inventory.test.ts",
    ];

    const fastCompatibility = [
      "test/contracts.test.ts",
      "test/host-tool-context.test.ts",
      "test/package-contract.test.ts",
      "test/surface.test.ts",
    ];

    test("the fast loop runs every full job except the compiler and cross-release checks", () => {
      const fast = planRun([]).jobs.map(({ job }) => job);
      const full = planRun(["--all"]).jobs.map(({ job }) => job);
      const fastFiles = new Set(filesFor([]));

      assert.ok(fast.every((job) => job.files.length > 0));
      assert.deepEqual(
        fast,
        full.filter((job) => !(job.ciOnly === true))
      );
      assert.deepEqual(
        new Set(filesFor(["--all"]).filter((file) => !fastFiles.has(file))),
        new Set([...crossRelease, ...compiler])
      );

      for (const file of [
        ...fastCompatibility,
        ...filesFor(["--suite", "harness"]),
        ...filesFor(["--suite", "product"]),
        "test/arbitraries.test.ts",
        "test/xstate-effect.test.ts",
        "test/machine-checks/machines-matrix.test.ts",
        "test/machine-checks/semantic-policy.test.ts",
      ]) {
        // Full-package runs reach these same machine leaves through their wrapper.
        assert.ok(
          fastFiles.has(
            file.startsWith("test/machine-checks/")
              ? "test/machine-checks.test.ts"
              : file
          ),
          `${file} is missing from the fast loop`
        );
      }
    });

    test("suite, explicit selection, and stress runs retain the slow checks", () => {
      assert.deepEqual(
        new Set(filesFor(["--suite", "compatibility"])),
        new Set([...fastCompatibility, ...crossRelease])
      );

      assert.deepEqual(
        new Set(filesFor(["--suite", "policy"])),
        new Set([
          ...compiler,
          "test/arbitraries.test.ts",
          "test/machine-checks/machines-matrix.test.ts",
          "test/machine-checks/semantic-policy.test.ts",
          "test/xstate-effect.test.ts",
        ])
      );

      const stress = ["--stress-seed", "911", "--jobs", "2"];
      assert.deepEqual(filesFor(stress), filesFor(["--all"]));

      for (const file of [...crossRelease, ...compiler]) {
        assert.deepEqual(filesFor(["--selected", file]), [file]);
        assert.deepEqual(filesFor([...stress, "--", file]), [file]);
      }

      assert.deepEqual(filesFor(["--selected", "test/arbitraries.test.ts"]), [
        "test/arbitraries.test.ts",
      ]);
    });

    const machineWrapper = "test/machine-checks.test.ts";

    const machineProduct = [
      "test/machine-checks/machine-protocol.test.ts",
      "test/machine-checks/machine-routing.test.ts",
    ];

    const machinePolicy = [
      "test/machine-checks/machines-matrix.test.ts",
      "test/machine-checks/semantic-policy.test.ts",
    ];

    test("Full CI replaces the machine wrapper with exactly its imported leaves", () => {
      for (const [suite, expected] of [
        ["product", machineProduct],
        ["policy", machinePolicy],
        ["compatibility", []],
        ["harness", []],
      ] as const) {
        const files = filesFor(["--suite", suite]);
        assert.ok(!files.includes(machineWrapper));
        assert.deepEqual(
          files
            .filter((file) => file.startsWith("test/machine-checks/"))
            .toSorted(),
          expected
        );
      }
    });

    test("Full CI rejects extra imports and inline code in the machine wrapper", async () => {
      const root = makeTestDir("directorate-machine-wrapper-");

      installRunner(root);
      mkdirSync(path.join(root, "test/machine-checks"));
      const source = readFileSync(path.join(pkg, machineWrapper), "utf-8");
      const extra = "test/machine-checks/extra.test.ts";

      for (const file of [...machineProduct, ...machinePolicy, extra]) {
        writeFileSync(
          path.join(root, file),
          'import { test } from "bun:test";\ntest("fixture", () => {});\n'
        );
      }

      const launch = async () =>
        await run(["test/run.ts", "--suite", "product"], { cwd: root });

      writeFileSync(path.join(root, machineWrapper), source);
      const clean = await launch();
      assert.equal(clean.status, 0, clean.stderr);
      assert.match(clean.stdout, /\b2 tests passed\b/u);

      const expectDrift = async (changed: string, diagnostic: RegExp) => {
        writeFileSync(path.join(root, machineWrapper), changed);
        const result = await launch();
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(
          result.stderr,
          /machine-checks\.test\.ts must contain only side-effect imports matching machineCheckLeaves/u
        );
        assert.match(result.stderr, diagnostic);
      };

      await expectDrift(
        `${source}\nimport "./machine-checks/extra.test.ts";\n`,
        /extra\.test\.ts/u
      );
      await expectDrift(
        `${source}\ntest("inline test", () => {});\n`,
        /unexpected code near test/u
      );
    });

    test("a selected leaf runs in its wrapper's slot in the shared shard", () => {
      const files = [
        "test/pure-platform/claims.ts",
        "test/records-store.test.ts",
      ];

      assert.deepEqual(filesFor(["--selected", ...files.toReversed()]), files);
    });

    test("test:file preserves a name filter through the strict runner and labels the run partial", async () => {
      await withScratch("directorate-test-file-", async (scratch) => {
        const { scripts } = Schema.decodeSync(
          Schema.fromJsonString(
            Schema.Struct({
              scripts: Schema.Struct({ "test:file": Schema.String }),
            })
          )
        )(readFileSync(path.join(pkg, "package.json"), "utf-8"));

        const file = "test/plugin-settings.test.ts";
        const pattern = "^marker with spaces$";

        installRunner(scratch);

        const sources = {
          "package.json": JSON.stringify({
            scripts: {
              build: "bun build-marker.ts",
              "test:file": scripts["test:file"],
            },
          }),
          "build-marker.ts":
            'const marker = Bun.file("build-marker"); await Bun.write(marker, (await marker.exists() ? await marker.text() : "") + "built\\n");',
          "test/bun-harness-preload.mjs":
            'process.env.FIXTURE_PRELOAD = "loaded";',
          [file]: `
import { expect, test } from "bun:test";
test("marker with spaces", async () => {
  expect(process.env.DIRECTORATE_BUN_PRELOAD).toBe("1");
  expect(process.env.FIXTURE_PRELOAD).toBe("loaded");
  expect(await Bun.file("build-marker").exists()).toBe(true);
});
test("unmatched marker", () => { throw new Error("the unmatched test ran"); });
`,
        };

        for (const [name, source] of Object.entries(sources)) {
          writeFileSync(path.join(scratch, name), source);
        }

        const launch = async (spelling: string) => {
          const result = await run(
            ["run", "--silent", "test:file", spelling, "-t", pattern],
            { cwd: scratch }
          );

          assert.equal(result.status, 0, result.stdout + result.stderr);
          assert.equal(result.stderr, "");
          assert.match(
            result.stdout,
            /^Partial package test run: test\/plugin-settings\.test\.ts \(-t "\^marker with spaces\$"\)/u
          );
          assert.match(result.stdout, /\b1 tests passed\b/u);
        };

        await launch(`./${file}`);
        await launch(file);

        assert.equal(
          readFileSync(path.join(scratch, "build-marker"), "utf-8"),
          "built\nbuilt\n"
        );

        const unfiltered = await run(["run", "--silent", "test:file", file], {
          cwd: scratch,
        });

        assert.equal(
          unfiltered.status,
          1,
          unfiltered.stdout + unfiltered.stderr
        );
        assert.match(unfiltered.stdout, /^Partial package test run:/u);
        assert.match(unfiltered.stderr, /the unmatched test ran/u);
      });
    });

    test("wrapper tests and imported bare leaves run in each package lane", async () => {
      await Effect.runPromise(
        Effect.gen(function* wrapperCoverage() {
          const fs = yield* FileSystem.FileSystem;
          const paths = yield* Path.Path;

          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "directorate-wrapper-",
          });

          const wrapper = "test/plugin-core.test.ts";

          installRunner(root);
          yield* fs.makeDirectory(paths.join(root, "test/plugin-core"));

          const passing = `import { test } from "bun:test";\ntest("fixture", () => {});\n`;
          yield* fs.writeFileString(
            paths.join(root, "test/plugin-core/plain.test.ts"),
            passing
          );
          yield* fs.writeFileString(
            paths.join(root, "test/plugin-core/other.ts"),
            passing
          );
          yield* fs.writeFileString(
            paths.join(root, wrapper),
            'import "./plugin-core/plain.test.ts";\nimport "./plugin-core/other.ts";\n'
          );

          const selected = ["--selected", wrapper];

          const launch = async (args: string[]) =>
            await run(["test/run.ts", ...args], { cwd: root });

          const split = yield* Effect.promise(
            async () => await launch(selected)
          );

          assert.equal(split.status, 0, split.stderr);
          assert.match(split.stdout, /\b2 tests passed\b/u);

          yield* fs.writeFileString(
            paths.join(root, wrapper),
            'import "./plugin-core/plain.test.ts";\nimport "./plugin-core/other.ts";\n' +
              'import { test } from "bun:test";\ntest("wrapper fixture", () => { throw Error("wrapper ran"); });\n'
          );

          for (const args of [
            [],
            ["--all"],
            ["--suite", "product"],
            selected,
          ]) {
            const result = yield* Effect.promise(
              async () => await launch(args)
            );

            assert.equal(result.status, 1, result.stdout + result.stderr);
            assert.match(result.stderr, /wrapper ran/u);
          }
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
        )
      );
    });
  });

  describe("validateBunTest", () => {
    const banner = "bun test v1.4.5 (a7733435)\n";
    const pass = "\n 1 pass\n 0 fail\nRan 1 test across 1 file. [1ms]\n";

    const junit =
      '<testsuites tests="1" assertions="0" failures="0" skipped="0">';

    const omitted =
      '<testsuites tests="2" assertions="0" failures="0" skipped="1">';

    const missingPasses =
      "Bun suite failed, skipped tests, or did not report any passing tests.";

    const dirty = "Bun emitted unexpected stdout or stderr.";

    for (const [name, stdout, stderr, report, failure] of [
      ["one test with no assertions", banner, pass, junit, undefined],
      ["dirty stdout", `${banner}unexpected stdout\n`, pass, junit, dirty],
      ["dirty stderr", banner, `unexpected stderr\n${pass}`, junit, dirty],
      ["bad banner", "bun test\n", pass, junit, dirty],
      [
        "unlisted skip",
        banner,
        "\n 1 pass\n 1 skip\n 0 fail\nRan 2 tests across 1 file. [1ms]\n",
        `${omitted}
<testcase name="skip" file="probe.test.ts">
  <skipped />
</testcase>`,
        missingPasses,
      ],
      [
        "todo",
        banner,
        "\n 1 pass\n 1 todo\n 0 fail\nRan 2 tests across 1 file. [1ms]\n",
        omitted,
        dirty,
      ],
      [
        "zero tests",
        banner,
        "\n 0 pass\n 0 fail\nRan 0 tests across 1 file. [1ms]\n",
        '<testsuites tests="0" assertions="0" failures="0" skipped="0">',
        missingPasses,
      ],
      [
        "runner failure",
        banner,
        "\n 1 pass\n 1 fail\nRan 2 tests across 1 file. [1ms]\n",
        '<testsuites tests="2" assertions="0" failures="1" skipped="0">',
        missingPasses,
      ],
      [
        "mismatched console run count",
        banner,
        pass.replace("Ran 1 test", "Ran 2 tests"),
        junit,
        missingPasses,
      ],
      [
        "mismatched JUnit test count",
        banner,
        pass,
        junit.replace('tests="1"', 'tests="2"'),
        missingPasses,
      ],
      [
        "mismatched JUnit skip count",
        banner,
        pass,
        junit.replace('skipped="0"', 'skipped="1"'),
        missingPasses,
      ],
    ] as const) {
      test(name, () => {
        assert.deepEqual(validateBunTest(stdout, stderr, report, false), {
          failure,
          passed: failure === undefined ? 1 : 0,
        });
      });
    }
  });

  test.concurrent("the package scheduler starts another job before the first completes only when it has a free slot", async () => {
    assert.deepEqual(await order(1), [
      "start first",
      "finish first",
      "start second",
      "finish second",
    ]);
    assert.deepEqual(await order(2), [
      "start first",
      "start second",
      "finish second",
      "finish first",
    ]);
  });

  test.concurrent("stress seeds reach workers, and a failed shard command replays", async () => {
    await withScratch("directorate stress-", async (scratch) => {
      const first = path.join(scratch, "a.test.ts");
      const second = path.join(scratch, "b.test.ts");

      const probe = `
import { expect, test } from "bun:test";
const seed = process.env.DIRECTORATE_DISPATCH_SEED;
`;

      installRunner(scratch);
      writeFileSync(
        first,
        `${probe}
test("the first worker uses the pass seed for every stress property", () => {
  expect(process.env.DIRECTORATE_SCHEDULE_SEED).toBe(seed);
  expect(process.env.SHIP_HANDOFF_SEED).toBe(seed);
  expect(process.env.SHIP_HANDOFF_REPLAY).toBeUndefined();
  expect(process.env.SHIP_HANDOFF_RUNS).toBeUndefined();
  expect(["911", "912"]).toContain(seed);
});
`
      );
      writeFileSync(
        second,
        `${probe}
test("second worker observes pass seed", () => {
  if (seed === "911") {
    throw new Error("fixture failure for seed 911");
  }
  expect(seed).toBe("912");
});
`
      );

      const options = {
        cwd: scratch,
        env: {
          ...process.env,
          PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env["PATH"] ?? ""}`,
          SHIP_HANDOFF_REPLAY: "local replay must not leak",
          SHIP_HANDOFF_RUNS: "999",
        },
      };

      const launch = async (seed: string, jobs: string) =>
        await run(
          [
            "test/run.ts",
            "--stress-seed",
            seed,
            "--jobs",
            jobs,
            "--",
            first,
            second,
          ],
          options
        );

      const [failed, passed] = await Promise.all([
        launch("911", "1"),
        launch("912", "2"),
      ]);

      assert.equal(failed.status, 1, failed.stdout + failed.stderr);
      assert.doesNotMatch(failed.stdout + failed.stderr, /✔/u);
      assert.match(failed.stderr, /✖ 1 of 2 Bun test jobs failed/u);
      assert.match(failed.stderr, /fixture failure for seed 911/u);

      const command =
        /Replay shard from [^:]+: (?<command>.* --shard 1 -- .*)/u.exec(
          failed.stderr
        )?.groups?.["command"];

      assert.ok(command !== undefined && command !== "", failed.stderr);
      assert.match(command, /--stress-seed 911 --jobs 1 --shard 1/u);

      // Exercise the printed shell quoting while replacing the shell with Bun.
      const replay =
        Bun.which("sh") === null
          ? await (async () => {
              const result = await Bun.$`${{ raw: command }}`
                .cwd(options.cwd)
                .env(options.env)
                .nothrow()
                .quiet();

              return {
                status: result.exitCode,
                stderr: result.stderr.toString(),
                stdout: result.stdout.toString(),
              };
            })()
          : await run(["-c", `exec ${command}`], options, "sh");

      assert.equal(replay.status, 1, replay.stdout + replay.stderr);
      assert.doesNotMatch(replay.stdout + replay.stderr, /✔/u);
      assert.match(replay.stderr, /✖ 1 of 1 Bun test jobs failed/u);
      assert.match(replay.stderr, /fixture failure for seed 911/u);

      assert.equal(passed.status, 0, passed.stdout + passed.stderr);
      assert.equal(passed.stderr, "");
      assert.match(passed.stdout, /2 tests passed.*\(2 jobs\)/u);
    });
  }, 35_000);

  test.concurrent("the selected runner discovers a bare TypeScript leaf and isolates each leaf's teardown hooks", async () => {
    await withScratch("directorate-ci-leaves-", async (scratch) => {
      const harnessLeaves = [
        "test/machine-checks/machine-protocol.test.ts",
        "test/machine-checks/machine-routing.test.ts",
        "test/plugin-core/binding.test.ts",
        "test/plugin-core/chaos.ts",
      ];

      installRunner(scratch);

      const harnessFile = path.join(scratch, "test/harness.ts");
      // Model the real harness's module-level, file-local registration. Loading
      // this shared module in a multi-file worker only registers the first
      // file's hook. The harness suite tests the real host world's contents.
      writeFileSync(
        harnessFile,
        `import { afterEach } from "bun:test";
let world = {};
export const registerHarnessAfterEach = (register) =>
  register(() => { world = {}; });
if (process.env.DIRECTORATE_BUN_PRELOAD !== "1") {
  registerHarnessAfterEach(afterEach);
}
export const testWorld = () => world;
`
      );
      copyFileSync(
        path.join(pkg, "test/bun-harness-preload.mjs"),
        path.join(scratch, "test/bun-harness-preload.mjs")
      );

      for (const file of harnessLeaves) {
        const leaf = path.join(scratch, file);
        mkdirSync(path.dirname(leaf), { recursive: true });
        writeFileSync(
          leaf,
          `import { expect, test } from "bun:test";
import { testWorld } from "../harness.ts";
let firstWorld;
test("the harness has a host world", () => {
  firstWorld = testWorld();
  expect(firstWorld).toBeDefined();
});
test("teardown replaced the host world", () => {
  expect(testWorld()).not.toBe(firstWorld);
});
`
        );
      }

      const result = await run(
        ["test/run.ts", "--selected", ...harnessLeaves],
        {
          cwd: scratch,
        }
      );

      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(
        result.stdout,
        "✔ 8 tests passed via bun test across 4 files (4 jobs)\n"
      );
    });
  }, 35_000);

  test.concurrent("the package runner allows two named platform skips in one shard", () => {
    const stdout = "bun test v1.4.5 (a7733435)\n";

    const stderr =
      "\n 1 pass\n 2 skip\n 0 fail\nRan 3 tests across 2 files. [1ms]\n";

    const first = `<testcase name="unreadable dependency" file="test/git-tools.test.ts">
      <skipped />
    </testcase>`;

    const second = `<testcase name="stopped holder" file="test\\records-lease.test.ts">
      <skipped />
    </testcase>`;

    const allowedSkips = [
      {
        files: ["test/git-tools.test.ts", "test/git-tools/seal-fixes.test.ts"],
        name: "unreadable dependency",
      },
      { files: ["test/records-lease.test.ts"], name: "stopped holder" },
    ];

    const validate = (testcases: string, allowances = allowedSkips) =>
      validateBunTest(
        stdout,
        stderr,
        `<testsuites tests="3" assertions="0" failures="0" skipped="2">
           ${testcases}
         </testsuites>`,
        false,
        allowances,
        pkg
      );

    const accepted = { failure: undefined, passed: 1 };
    assert.deepEqual(validate(first + second), accepted);
    assert.deepEqual(
      validate(
        first +
          second.replace(
            "test\\records-lease.test.ts",
            path.join(pkg, "test/records-lease.test.ts")
          )
      ),
      accepted
    );
    assert.deepEqual(
      validate(
        first + second,
        allowedSkips.map((allowed) => ({
          ...allowed,
          files: allowed.files.map((file) => path.join(pkg, file)),
        }))
      ),
      accepted
    );
    assert.ok(
      (validate(first + second.replace("stopped holder", "other")).failure ??
        "") !== ""
    );
    assert.ok(
      (validate(first + second.replace("records-lease", "other")).failure ??
        "") !== ""
    );
    assert.ok(
      (validate(
        first +
          second.replace(
            "test\\records-lease.test.ts",
            "../test/records-lease.test.ts"
          )
      ).failure ?? "") !== ""
    );
    assert.ok((validate(first + first).failure ?? "") !== "");
    assert.ok((validate(first).failure ?? "") !== "");
  });

  test.concurrent("a real Bun shard accepts an allowed relative skip and rejects it when unlisted", async () => {
    await withScratch("directorate-ci-skip-", async (scratch) => {
      const file = "test/probe.test.ts";

      mkdirSync(path.join(scratch, "test"));
      writeFileSync(
        path.join(scratch, file),
        `import { test } from "bun:test";
test("pass", () => {});
test.skip("platform skip", () => {});
`
      );

      const args = [`./${file}`];

      const [allowed, unlisted] = await Promise.all([
        runBunTests(args, {
          allowedSkips: [{ files: [file], name: "platform skip" }],
          cwd: scratch,
        }),
        runBunTests(args, { cwd: scratch }),
      ]);

      assert.equal(allowed.code, 0);
      assert.equal(allowed.failure, undefined);
      assert.equal(allowed.passed, 1);
      assert.match(allowed.stderr, /\n 1 pass\n 1 skip\n 0 fail\n/u);

      assert.equal(unlisted.code, 0);
      assert.equal(unlisted.passed, 0);
      assert.equal(
        unlisted.failure,
        "Bun suite failed, skipped tests, or did not report any passing tests."
      );
    });
  });

  test.concurrent("the package runner fails a dirty shard even when Bun exits zero", async () => {
    await withScratch("directorate-ci-output-", async (scratch) => {
      installRunner(scratch);
      const file = path.join(scratch, "dirty.test.ts");
      writeFileSync(
        file,
        `import { test } from "bun:test";
test("pass", () => console.log("unexpected stdout"));
`
      );

      const result = await run(["test/run.ts", "--selected", file], {
        cwd: scratch,
      });

      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /unexpected stdout\n/u);
      assert.match(result.stderr, /Bun emitted unexpected stdout or stderr\./u);
      assert.match(result.stderr, /1 of 1 Bun test jobs failed/u);
    });
  }, 60_000);

  test.concurrent("the positive package launcher keeps a caller's Git ignore out of Bun workers", async () => {
    await withScratch("directorate-ci-home-", async (home) => {
      installRunner(home);
      mkdirSync(path.join(home, "git"));
      writeFileSync(path.join(home, "git", "ignore"), "src/\n");

      const probe = path.join(home, "ignore.test.ts");
      writeFileSync(
        probe,
        `
import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("the caller's Git ignore does not apply inside the worker", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "git-ignore-"));
  try {
    const git = (args, env = process.env) =>
      Bun.spawnSync(["git", ...args], { cwd: repo, env, stderr: "pipe" });
    const init = git(["init", "--quiet", "--template="]);
    assert.equal(init.exitCode, 0, init.stderr.toString());
    assert.equal(init.stderr.toString(), "");
    mkdirSync(path.join(repo, "src"));
    writeFileSync(path.join(repo, "src", "a.ts"), "");

    const args = ["check-ignore", "src/a.ts"];
    const ignored = git(args, {
      ...process.env, XDG_CONFIG_HOME: ${JSON.stringify(home)},
    });
    assert.equal(ignored.exitCode, 0, ignored.stderr.toString());
    assert.equal(ignored.stdout.toString(), "src/a.ts\\n");
    assert.equal(ignored.stderr.toString(), "");

    const isolated = git(args);
    assert.equal(isolated.exitCode, 1, isolated.stderr.toString());
    assert.equal(isolated.stdout.toString(), "");
    assert.equal(isolated.stderr.toString(), "");
  } finally {
    rmSync(repo, { recursive: true });
  }
});
`
      );

      const result = await run([import.meta.filename, home, probe], {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: home,
        },
        timeout: 60_000,
      });

      assert.ok(!readdirSync(home).some((name) => name.startsWith("suite-")));
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /^Partial package test run:/u);
      assert.match(result.stdout, /\b1 tests passed\b/u);
      assert.equal(result.stderr, "");
    });
  }, 60_000);
} else {
  assert.ok(ignoreProbe !== undefined && ignoreProbe !== "");
  await Effect.runPromise(
    testPath.pipe(
      Effect.flatMap((testBin) =>
        execute({
          args: ["test/run.ts", "--file", ignoreProbe],
          command: process.execPath,
          cwd: isolate,
          isolateTemp: isolate,
          quietStderr: false,
          testBin,
        })
      ),
      Effect.scoped,
      Effect.provide(platform)
    )
  );
}
