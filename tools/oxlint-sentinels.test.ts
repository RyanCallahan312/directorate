import { afterAll, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { decodeOxlintOutput } from "../packages/opencode-directorate/test/ci/oxlint-output.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const oxlintConfig = path.join(repoRoot, "oxlint.config.ts");

interface SentinelOutcome {
  readonly code: number;
  readonly diagnostics: readonly string[];
  readonly files: number;
  readonly stderr: string;
}

const validateSentinel = (
  outcome: SentinelOutcome,
  expectedCodes: readonly string[]
) => {
  assert.equal(
    outcome.stderr,
    "",
    `oxlint emitted unexpected stderr: ${outcome.stderr}`
  );
  assert.equal(outcome.files, 1, "oxlint should lint exactly one fixture file");

  if (expectedCodes.length === 0) {
    assert.equal(outcome.code, 0, "clean fixture should exit 0");
  } else {
    assert.notEqual(
      outcome.code,
      0,
      `violating fixture must exit non-zero (expected ${expectedCodes.join(", ")})`
    );
  }

  assert.deepEqual(outcome.diagnostics, expectedCodes);
};

const runOxlintFixture = async (
  dir: string,
  filename: string,
  content: string
): Promise<SentinelOutcome> => {
  const file = path.join(dir, filename);
  await writeFile(file, content);

  const proc = Bun.spawn(
    [
      process.execPath,
      "run",
      "--silent",
      "oxlint",
      "--config",
      oxlintConfig,
      "--format",
      "json",
      "--no-ignore",
      file,
    ],
    {
      cwd: repoRoot,
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    }
  );

  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  if (stderr !== "") {
    return { code, diagnostics: [], files: 0, stderr };
  }

  const parsed = decodeOxlintOutput(JSON.parse(stdout));

  return {
    code,
    diagnostics: parsed.diagnostics.map((diagnostic) => diagnostic.code),
    files: parsed.number_of_files,
    stderr,
  };
};

const fixtureRoots: string[] = [];

const makeFixtureDir = async () => {
  const base = process.env["DIRECTORATE_SYSTEM_TMPDIR"] ?? tmpdir();

  const dir = await mkdtemp(
    path.join(await realpath(base), "directorate-oxlint-sentinel-")
  );

  fixtureRoots.push(dir);

  return dir;
};

afterAll(async () => {
  await Promise.all(
    fixtureRoots.map((root) => rm(root, { force: true, recursive: true }))
  );
});

test.concurrent("effect-starter/no-global-this-or-declare-module fires on violating fixtures and passes clean fixtures", async () => {
  const dir = await makeFixtureDir();

  const clean = await runOxlintFixture(
    dir,
    "clean-global.ts",
    "export const read = (value: number) => value + 1;\n"
  );

  validateSentinel(clean, []);

  const globalThisViolation = await runOxlintFixture(
    dir,
    "violates-global-this.ts",
    "export const read = () => globalThis;\n"
  );

  validateSentinel(globalThisViolation, [
    "effect-starter(no-global-this-or-declare-module)",
  ]);

  const declareModuleViolation = await runOxlintFixture(
    dir,
    "violates-declare-module.ts",
    'declare module "ambient-sentinel" {\n  export const flag: boolean;\n}\n'
  );

  validateSentinel(declareModuleViolation, [
    "effect-starter(no-global-this-or-declare-module)",
  ]);
});

test.concurrent("xstate-effect/no-inline-effect fires on inline action and spawn fixtures and passes clean fixtures", async () => {
  const dir = await makeFixtureDir();

  const clean = await runOxlintFixture(
    dir,
    "clean-xstate.ts",
    [
      "interface Enqueue {",
      "  (action: string, params: number): void;",
      "  readonly spawn: (actor: string) => void;",
      "}",
      "",
      "export const dispatch = (enq: Enqueue) => {",
      '  enq("save", 1);',
      '  enq.spawn("worker");',
      "};",
      "",
    ].join("\n")
  );

  validateSentinel(clean, []);

  const inlineActionViolation = await runOxlintFixture(
    dir,
    "violates-inline-action.ts",
    [
      'import { Effect } from "effect";',
      "",
      "export const dispatch = (",
      "  enq: (action: () => Effect.Effect<number>) => void",
      ") => {",
      "  enq(() => Effect.succeed(1));",
      "};",
      "",
    ].join("\n")
  );

  validateSentinel(inlineActionViolation, ["xstate-effect(no-inline-effect)"]);

  const inlineSpawnViolation = await runOxlintFixture(
    dir,
    "violates-inline-spawn.ts",
    [
      'import { Effect } from "effect";',
      "",
      "export const dispatch = (",
      "  enq: { readonly spawn: (logic: number) => void },",
      "  createEffectLogic: (run: () => Effect.Effect<number>) => number",
      ") => {",
      "  enq.spawn(createEffectLogic(() => Effect.succeed(1)));",
      "};",
      "",
    ].join("\n")
  );

  validateSentinel(inlineSpawnViolation, ["xstate-effect(no-inline-effect)"]);
});

test("sentinel validator rejects loader stderr, extra diagnostics, and clean exits on violations", () => {
  assert.throws(
    () =>
      validateSentinel(
        {
          code: 1,
          diagnostics: ["xstate-effect(no-inline-effect)"],
          files: 1,
          stderr: "Failed to load JS plugin",
        },
        ["xstate-effect(no-inline-effect)"]
      ),
    /unexpected stderr/u
  );

  assert.throws(
    () =>
      validateSentinel(
        {
          code: 1,
          diagnostics: [
            "xstate-effect(no-inline-effect)",
            "eslint(no-unused-vars)",
          ],
          files: 1,
          stderr: "",
        },
        ["xstate-effect(no-inline-effect)"]
      ),
    /AssertionError/u
  );

  assert.throws(
    () =>
      validateSentinel(
        {
          code: 0,
          diagnostics: ["effect-starter(no-global-this-or-declare-module)"],
          files: 1,
          stderr: "",
        },
        ["effect-starter(no-global-this-or-declare-module)"]
      ),
    /must exit non-zero/u
  );
});
