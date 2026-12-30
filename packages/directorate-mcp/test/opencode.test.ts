import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Path,
  Schema,
} from "effect";

import { OpenCode, resolveOpenCodeCommand } from "../src/opencode.ts";

const isWindowsPlatform = Schema.is(Schema.Literal("win32"));

const nodeLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer))
);

const NPM_EXE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*',
].join("\r\n");

const NPM_NODE_SHIM = [
  "@ECHO off",
  "SETLOCAL",
  "CALL :find_dp0",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  ")",
  '"%_prog%"  "%dp0%\\node_modules\\opencode-cli\\bin\\opencode.mjs" %*',
  "ENDLOCAL",
  "EXIT /b %errorlevel%",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
].join("\r\n");

const FAKE_OPENCODE_SCRIPT = `
const [subcommand, operation] = process.argv.slice(2);
if (subcommand === "api" && operation === "session.active") {
  process.stdout.write(JSON.stringify({ data: { ses_from_shim: { type: "running" } } }));
} else {
  process.stdout.write(JSON.stringify({ data: [] }));
}
`;

describe("resolveOpenCodeCommand", () => {
  it.effect(
    "unwraps an npm-installed Windows opencode.cmd shim on PATH to its native opencode.exe",
    () =>
      Effect.gen(function* windowsPathExeShim() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const npmDir = yield* fs.makeTempDirectoryScoped({
          prefix: "directorate-npm-bin-",
        });

        const nativeExe = path.join(
          npmDir,
          "node_modules",
          "@opencode",
          "cli",
          "bin",
          "opencode.exe"
        );

        yield* fs.makeDirectory(path.dirname(nativeExe), { recursive: true });
        yield* fs.writeFileString(nativeExe, "");
        yield* fs.writeFileString(
          path.join(npmDir, "opencode.cmd"),
          NPM_EXE_SHIM
        );

        const resolved = yield* resolveOpenCodeCommand("opencode", {
          isWindows: true,
          nodeBin: "/usr/bin/node",
          pathEnv: npmDir,
        });

        expect(resolved.command).toBe(path.resolve(nativeExe));
        expect(resolved.prefixArgs).toStrictEqual([]);
      }).pipe(Effect.provide(nodeLayer))
  );

  it.effect(
    "prefers a native opencode.exe over opencode.cmd when both exist in the same PATH directory",
    () =>
      Effect.gen(function* prefersNativeExe() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const binDir = yield* fs.makeTempDirectoryScoped({
          prefix: "directorate-native-bin-",
        });

        const nativeExe = path.join(binDir, "opencode.exe");
        yield* fs.writeFileString(nativeExe, "");
        yield* fs.writeFileString(
          path.join(binDir, "opencode.cmd"),
          "@echo off\r\necho custom\r\n"
        );

        const resolved = yield* resolveOpenCodeCommand("opencode", {
          isWindows: true,
          nodeBin: "/usr/bin/node",
          pathEnv: binDir,
        });

        expect(resolved.command).toBe(nativeExe);
        expect(resolved.prefixArgs).toStrictEqual([]);
      }).pipe(Effect.provide(nodeLayer))
  );

  it.effect(
    "unwraps an explicit DIRECTORATE_OPENCODE_BIN .cmd shim targeting a Node script",
    () =>
      Effect.gen(function* explicitNodeShim() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const npmDir = yield* fs.makeTempDirectoryScoped({
          prefix: "directorate-node-shim-",
        });

        const script = path.join(
          npmDir,
          "node_modules",
          "opencode-cli",
          "bin",
          "opencode.mjs"
        );

        yield* fs.makeDirectory(path.dirname(script), { recursive: true });
        yield* fs.writeFileString(script, FAKE_OPENCODE_SCRIPT);
        const shim = path.join(npmDir, "opencode.cmd");
        yield* fs.writeFileString(shim, NPM_NODE_SHIM);

        const resolved = yield* resolveOpenCodeCommand(shim, {
          isWindows: true,
          nodeBin: process.execPath,
          pathEnv: "",
        });

        expect(resolved.command).toBe(process.execPath);
        expect(resolved.prefixArgs).toStrictEqual([path.resolve(script)]);
      }).pipe(Effect.provide(nodeLayer))
  );

  it.effect(
    "prefers the .cmd sibling over an extensionless POSIX shell shim for an explicit Windows override",
    () =>
      Effect.gen(function* extensionlessOverride() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const npmDir = yield* fs.makeTempDirectoryScoped({
          prefix: "directorate-extensionless-shim-",
        });

        const script = path.join(
          npmDir,
          "node_modules",
          "opencode-cli",
          "bin",
          "opencode.mjs"
        );

        yield* fs.makeDirectory(path.dirname(script), { recursive: true });
        yield* fs.writeFileString(script, FAKE_OPENCODE_SCRIPT);
        const barePath = path.join(npmDir, "opencode");
        yield* fs.writeFileString(barePath, '#!/bin/sh\nexec node "$@"\n');
        yield* fs.writeFileString(`${barePath}.cmd`, NPM_NODE_SHIM);

        const resolved = yield* resolveOpenCodeCommand(barePath, {
          isWindows: true,
          nodeBin: process.execPath,
          pathEnv: "",
        });

        expect(resolved.command).toBe(process.execPath);
        expect(resolved.prefixArgs).toStrictEqual([path.resolve(script)]);
      }).pipe(Effect.provide(nodeLayer))
  );

  it.effect(
    "skips an unusable early Windows .cmd shim on PATH when a working native opencode.exe exists later",
    () =>
      Effect.gen(function* orphanShimFallback() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const staleDir = yield* fs.makeTempDirectoryScoped({
          prefix: "directorate-stale-npm-",
        });

        const nativeDir = yield* fs.makeTempDirectoryScoped({
          prefix: "directorate-native-later-",
        });

        yield* fs.writeFileString(
          path.join(staleDir, "opencode.cmd"),
          NPM_EXE_SHIM
        );

        const nativeExe = path.join(nativeDir, "opencode.exe");
        yield* fs.writeFileString(nativeExe, "");

        const resolved = yield* resolveOpenCodeCommand("opencode", {
          isWindows: true,
          nodeBin: process.execPath,
          pathEnv: `${staleDir};${nativeDir}`,
        });

        expect(resolved.command).toBe(nativeExe);
        expect(resolved.prefixArgs).toStrictEqual([]);
      }).pipe(Effect.provide(nodeLayer))
  );

  it.effect(
    "reports an actionable error for an unrecognized Windows .cmd shim instead of passing it to shell-free spawn",
    () =>
      Effect.gen(function* unrecognizedShim() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const binDir = yield* fs.makeTempDirectoryScoped({
          prefix: "directorate-custom-shim-",
        });

        const shim = path.join(binDir, "opencode.cmd");
        yield* fs.writeFileString(shim, "@echo off\r\nmy-wrapper %*\r\n");

        const failure = yield* Effect.flip(
          resolveOpenCodeCommand(shim, {
            isWindows: true,
            nodeBin: process.execPath,
            pathEnv: "",
          })
        );

        expect(failure._tag).toBe("OpenCodeUnavailable");
        expect(failure.message).toContain("Windows batch shim");
        expect(failure.message).toContain("opencode.exe");
      }).pipe(Effect.provide(nodeLayer))
  );

  it.effect("leaves executables untouched on non-Windows platforms", () =>
    Effect.gen(function* posixPassthrough() {
      const resolved = yield* resolveOpenCodeCommand("opencode", {
        isWindows: false,
        nodeBin: "/usr/bin/node",
        pathEnv: "/usr/local/bin",
      });

      expect(resolved.command).toBe("opencode");
      expect(resolved.prefixArgs).toStrictEqual([]);
    }).pipe(Effect.provide(nodeLayer))
  );

  if (isWindowsPlatform(process.platform)) {
    it.live(
      "on Windows: runs OpenCode through an actual npm .cmd shim with shell: false",
      () =>
        Effect.gen(function* realWindowsShim() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const npmDir = yield* fs.makeTempDirectoryScoped({
            prefix: "directorate-win-shim-live-",
          });

          const script = path.join(
            npmDir,
            "node_modules",
            "opencode-cli",
            "bin",
            "opencode.mjs"
          );

          yield* fs.makeDirectory(path.dirname(script), { recursive: true });
          yield* fs.writeFileString(script, FAKE_OPENCODE_SCRIPT);
          const shim = path.join(npmDir, "opencode.cmd");
          yield* fs.writeFileString(shim, NPM_NODE_SHIM);

          const layer = OpenCode.layer.pipe(
            Layer.provide(nodeLayer),
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({ DIRECTORATE_OPENCODE_BIN: shim })
              )
            )
          );

          const active = yield* Effect.gen(function* readActive() {
            const opencode = yield* OpenCode;

            return yield* opencode.runningSessions();
          }).pipe(Effect.provide(layer));

          expect([...active]).toStrictEqual(["ses_from_shim"]);
        }).pipe(Effect.provide(nodeLayer))
    );

    it.live(
      "on Windows: resolves the default opencode command from a mixed-case Path entry pointing to an npm shim",
      () =>
        Effect.gen(function* realWindowsDefaultPathShim() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const npmDir = yield* fs.makeTempDirectoryScoped({
            prefix: "directorate-win-path-shim-",
          });

          const script = path.join(
            npmDir,
            "node_modules",
            "opencode-cli",
            "bin",
            "opencode.mjs"
          );

          yield* fs.makeDirectory(path.dirname(script), { recursive: true });
          yield* fs.writeFileString(script, FAKE_OPENCODE_SCRIPT);
          yield* fs.writeFileString(
            path.join(npmDir, "opencode.cmd"),
            NPM_NODE_SHIM
          );

          const layer = OpenCode.layer.pipe(
            Layer.provide(nodeLayer),
            Layer.provide(
              ConfigProvider.layer(ConfigProvider.fromUnknown({ Path: npmDir }))
            )
          );

          const active = yield* Effect.gen(function* readActive() {
            const opencode = yield* OpenCode;

            return yield* opencode.runningSessions();
          }).pipe(Effect.provide(layer));

          expect([...active]).toStrictEqual(["ses_from_shim"]);
        }).pipe(Effect.provide(nodeLayer))
    );
  }
});
