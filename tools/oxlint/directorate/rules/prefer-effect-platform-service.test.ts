import { RuleTester } from "oxlint/plugins-dev";

import { preferEffectPlatformServiceRule } from "./prefer-effect-platform-service.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const secureRandom = { messageId: "secureRandom" };
const pathService = { messageId: "pathService" };
const fileSystem = { messageId: "fileSystem" };
const childProcess = { messageId: "childProcess" };

tester.run(
  "directorate/prefer-effect-platform-service",
  preferEffectPlatformServiceRule,
  {
    invalid: [
      {
        code: 'import { Effect } from "effect"; import fs from "node:fs"; const { promises: { readFile: read } } = fs; Effect.gen(function* () { fs.statSync("a"); return read("a"); });',
        errors: [fileSystem, fileSystem],
      },
      {
        code: 'import { Effect } from "effect"; import * as files from "node:fs/promises"; const write = files.writeFile; Effect.tryPromise(() => write("a", "data"));',
        errors: [fileSystem],
      },
      {
        code: 'import { sync } from "effect/Effect"; import { existsSync as exists } from "fs"; import { readFile } from "fs/promises"; sync(() => [exists("a"), readFile("a")]);',
        errors: [fileSystem, fileSystem],
      },
      {
        code: 'import { Effect } from "effect"; import cp from "node:child_process"; const { spawnSync: spawn } = cp; Effect.sync(() => spawn("git"));',
        errors: [childProcess],
      },
      {
        code: 'import { Effect } from "effect"; import { execFile as run } from "child_process"; Effect.callback(() => run("git"));',
        errors: [childProcess],
      },
      {
        code: 'import { Effect } from "effect"; Effect.gen(function* () { return [Bun.file("a"), Bun.write("a", "data"), Bun.spawn(["git"]), Bun.spawnSync(["git"])]; });',
        errors: [fileSystem, fileSystem, childProcess, childProcess],
      },
      {
        code: 'import { Effect } from "effect"; const { Bun: { file: open, spawn } } = globalThis; const run = () => [open("a"), spawn(["git"])]; Effect.sync(run);',
        errors: [fileSystem, childProcess],
      },
      {
        code: 'import { Effect } from "effect"; Effect.gen(function* () { return globalThis.crypto["randomUUID"](); });',
        errors: [secureRandom],
      },
      {
        code: 'import { Effect as E } from "effect"; import * as crypto from "node:crypto"; const { randomUUID: uuid } = crypto; const traced = E.fn("build"); traced(function* () { return uuid(); });',
        errors: [secureRandom],
      },
      {
        code: 'import { flatMap as chain } from "effect/Effect"; import { randomUUID as uuid } from "crypto"; chain(() => uuid());',
        errors: [secureRandom],
      },
      {
        code: 'import * as E from "effect/Effect"; import { dirname as parent } from "path"; const load = () => parent("a/b"); E.tryPromise({ try: load, catch: toDomainError });',
        errors: [pathService],
      },
      {
        code: 'import { Effect } from "effect"; import path from "node:path"; const { posix: { join: combine } } = path; const build = () => combine("a", "b"); Effect.suspend(build);',
        errors: [pathService],
      },
      {
        code: 'import { Effect } from "effect"; const { crypto: { randomUUID: uuid } } = globalThis; Effect.try({ try() { return uuid(); }, catch: toDomainError });',
        errors: [secureRandom],
      },
    ],
    valid: [
      'import { Effect } from "effect"; import fs from "node:fs"; import { readFile } from "node:fs/promises"; import { spawn } from "node:child_process"; const files = [fs.readFileSync("a"), readFile("a"), Bun.file("a"), Bun.write("a", "data")]; spawn("git"); Bun.spawn(["git"]); Bun.spawnSync(["git"]); Effect.sync(() => files);',
      'import { Effect } from "effect"; function run(Bun) { return Effect.sync(() => Bun.file("a")); } Effect.sync(() => Bun.inspect("a"));',
      'import { Effect } from "effect"; import path from "node:path"; const file = path.join("fixtures", "rows"); Effect.sync(() => file);',
      'import { Effect } from "effect"; Effect.succeed(crypto.randomUUID());',
      "const Effect = { sync: (run) => run() }; Effect.sync(() => crypto.randomUUID());",
      'import { Effect } from "effect"; function example(crypto, path) { return Effect.sync(() => [crypto.randomUUID(), path.join("a", "b")]); }',
      'import { Effect } from "effect"; import path from "node:path"; function example(Effect) { return Effect.sync(() => path.join("a", "b")); }',
      'import { Effect } from "effect"; import { SecureRandom } from "effect/crypto"; import * as Path from "effect/Path"; Effect.gen(function* () { return [(yield* Path.Path).join("a", "b"), yield* SecureRandom.randomUUIDv4]; });',
    ],
  }
);
