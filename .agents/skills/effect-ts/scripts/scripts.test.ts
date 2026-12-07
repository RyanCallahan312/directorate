// Validate skill: check-links.ts, verify-apis.ts, typecheck-examples.ts, and `bun test` on this file.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runCwd = process.cwd();
const temporaryDirectories: string[] = [];

const makeSkill = (files: Record<string, string>) => {
  const directory = mkdtempSync(join(tmpdir(), "effect-skill-test-"));
  temporaryDirectories.push(directory);
  for (const [path, content] of Object.entries(files)) {
    const target = join(directory, path);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  return directory;
};

const runScript = (name: string, skillRoot: string, args: string[] = []) => {
  const result = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, name), ...args],
    {
      cwd: runCwd,
      env: { ...Bun.env, EFFECT_SKILL_ROOT: skillRoot },
      stderr: "pipe",
      stdout: "pipe",
    }
  );
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("effect skill validators", () => {
  it("typechecks each markdown example as an isolated module", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts",
        "const declarationFromAnotherExample = 1",
        "```",
        "",
        "```ts",
        "declarationFromAnotherExample.toFixed()",
        "```",
      ].join("\n"),
    });

    const result = runScript("typecheck-examples.ts", skillRoot);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("declarationFromAnotherExample");
  });

  it("permits a named unstable API only in the fence that declares it", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts unstable=effect/process/ChildProcess#make",
        'import { ChildProcess } from "effect/process"',
        "export const make = ChildProcess.make",
        "```",
        "",
        "```ts",
        'import { ChildProcess } from "effect/process"',
        "export const make = ChildProcess.make",
        "```",
      ].join("\n"),
    });

    const result = runScript("typecheck-examples.ts", skillRoot);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("example-1.ts");
    expect(result.output).not.toContain("example-0.ts");
    expect(result.output).toContain("unstableApiUsage");
  });

  it("executes only marked fences on request and reports assertion failures", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts",
        'throw new Error("unmarked fence executed")',
        "```",
        "```ts test",
        'import { expect, test } from "bun:test"',
        'test("observable output", () => expect("private").toBe("public"))',
        "```",
      ].join("\n"),
    });

    const compile = runScript("typecheck-examples.ts", skillRoot);
    expect(compile.exitCode).toBe(0);
    expect(compile.output).not.toContain("observable output");

    const run = runScript("typecheck-examples.ts", skillRoot, ["--test"]);
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain("observable output");
    expect(run.output).not.toContain("unmarked fence executed");
  }, 30_000);

  it("rejects unexpected diagnostics from passing example tests", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts test",
        'import { expect, test } from "bun:test"',
        'test("passing assertion", () => {',
        '  console.warn("unexpected example warning")',
        "  expect(1).toBe(1)",
        "})",
        "```",
      ].join("\n"),
    });

    const result = runScript("typecheck-examples.ts", skillRoot, ["--test"]);

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("unexpected example warning");
    expect(result.output).toContain("1 pass");
  });

  it("rejects compiler suppression directives in examples", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts",
        "// @ts-ignore",
        "const value: string = 1",
        "```",
      ].join("\n"),
    });

    const result = runScript("typecheck-examples.ts", skillRoot);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("suppression directive");
  });

  it("recognizes TypeScript fence variants", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```TSX",
        "const Component = () => null",
        "const value = <Component />",
        "```",
      ].join("\n"),
    });

    const result = runScript("typecheck-examples.ts", skillRoot);

    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("1 isolated TypeScript example(s) compile");
  });

  it("rejects links to missing markdown fragments", () => {
    const skillRoot = makeSkill({
      "SKILL.md": "[missing](./reference.md#does-not-exist)\n",
      "reference.md": "# Existing heading\n",
    });

    const result = runScript("check-links.ts", skillRoot);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("does-not-exist");
  });

  it("ignores markdown links and headings inside code fences", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```md",
        "# Not a rendered heading",
        "[example](./missing.md)",
        "```",
        "",
        "# Real heading",
        "",
        "[self](#real-heading)",
      ].join("\n"),
    });

    const result = runScript("check-links.ts", skillRoot);

    expect(result.exitCode).toBe(0);
  });

  it("rejects Effect API symbols absent from the installed source", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts",
        'import { Effect } from "effect"',
        "Effect.thisApiDoesNotExist()",
        "```",
      ].join("\n"),
    });

    const result = runScript("verify-apis.ts", skillRoot);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("Effect.thisApiDoesNotExist");
  });

  it("rejects stale Effect APIs in inline code", () => {
    const skillRoot = makeSkill({
      "SKILL.md": "Use `Effect.catchAll` to recover.\n",
    });

    const result = runScript("verify-apis.ts", skillRoot);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("Effect.catchAll");
  });

  it("accepts shorthand exports from installed Effect modules", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts",
        'import { Schema } from "effect"',
        "declare const error: Schema.SchemaError",
        "```",
      ].join("\n"),
    });

    const result = runScript("verify-apis.ts", skillRoot);

    expect(result.exitCode).toBe(0);
  });

  it("accepts stable Effect 4 constructors and subpath imports", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts",
        'import { Config, Schema, Schedule } from "effect"',
        'import { HttpClient } from "effect/http"',
        'Config.Redacted("API_KEY")',
        "Schema.TaggedError",
        "Schedule.upTo({ times: 3 })",
        "HttpClient.filterStatusOk",
        "```",
      ].join("\n"),
    });

    expect(runScript("verify-apis.ts", skillRoot).exitCode).toBe(0);
  });

  it("rejects beta constructors and old module paths", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "Use `Schema.TaggedErrorClass`, `Config.string`, and `Schedule.both`.",
        "Import from `effect/unstable/http`.",
      ].join("\n"),
    });

    const result = runScript("verify-apis.ts", skillRoot);

    expect(result.exitCode).not.toBe(0);
    for (const stale of [
      "TaggedErrorClass",
      "Config.string",
      "Schedule.both",
      "effect/unstable/",
    ]) {
      expect(result.output).toContain(stale);
    }
  });

  it("checks aliased imports and subpath API members", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts",
        'import { Effect as Fx } from "effect"',
        'import { HttpClient } from "effect/http"',
        "Fx.thisApiDoesNotExist()",
        "HttpClient.thisApiDoesNotExist()",
        "```",
      ].join("\n"),
    });

    const result = runScript("verify-apis.ts", skillRoot);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("Effect.thisApiDoesNotExist");
    expect(result.output).toContain("HttpClient.thisApiDoesNotExist");
  });

  it("typechecks examples against stable Effect 4, not beta declarations", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts",
        'import { Config } from "effect"',
        'export const key = Config.redacted("API_KEY")',
        "```",
      ].join("\n"),
    });

    const result = runScript("typecheck-examples.ts", skillRoot);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("redacted");
  });

  it("rejects links escaping the skill directory", () => {
    const skillRoot = makeSkill({
      "SKILL.md": "[outside](..)\n",
    });

    const result = runScript("check-links.ts", skillRoot);

    expect(result.exitCode).not.toBe(0);
    expect(result.output.trim()).toBe(
      "check-links: 1 broken link(s)\nSKILL.md:1 -> .."
    );
  });

  it("checks platform and schema-issue API namespaces", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts",
        'import { FileSystem, SchemaIssue } from "effect"',
        'import { ChildProcess } from "effect/process"',
        "declare const issue: SchemaIssue.Issue",
        "ChildProcess.make",
        "FileSystem.FileSystem",
        "ChildProcess.doesNotExist()",
        "```",
      ].join("\n"),
    });

    const result = runScript("verify-apis.ts", skillRoot);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("ChildProcess.doesNotExist");
  });

  it("checks symbols in advanced schema, AI, HTTP API, and RPC namespaces", () => {
    const skillRoot = makeSkill({
      "SKILL.md": [
        "```ts",
        'import { LanguageModel } from "effect/ai"',
        'import { OpenApi } from "effect/http-api"',
        'import { RpcClient } from "effect/rpc"',
        'import { VariantSchema } from "effect/schema"',
        "LanguageModel.missing()",
        "OpenApi.missing()",
        "RpcClient.missing()",
        "VariantSchema.missing()",
        "```",
      ].join("\n"),
    });

    const result = runScript("verify-apis.ts", skillRoot);

    expect(result.exitCode).toBe(1);
    for (const namespace of [
      "LanguageModel",
      "OpenApi",
      "RpcClient",
      "VariantSchema",
    ]) {
      expect(result.output).toContain(`${namespace}.missing is not exported`);
    }
  });
});
