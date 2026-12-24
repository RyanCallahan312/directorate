import { afterAll, onTestFinished } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Effect, FileSystem } from "effect";

export const makeScratchDir = Effect.fnUntraced(function* makeScratchDir(
  prefix: string,
  options?: { readonly directory?: string; readonly realPath?: boolean }
) {
  const fs = yield* FileSystem.FileSystem;

  const dir = yield* fs.makeTempDirectoryScoped(
    options?.directory === undefined
      ? { prefix }
      : { directory: options.directory, prefix }
  );

  return options?.realPath === true ? yield* fs.realPath(dir) : dir;
});

const makeSyncDir = (
  prefix: string,
  onCleanup: (cleanup: () => void) => void,
  options?: { readonly realPath?: boolean }
) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));

  onCleanup(() => {
    rmSync(dir, { force: true, recursive: true });
  });

  return options?.realPath === true ? realpathSync(dir) : dir;
};

export const makeTestDir = (
  prefix: string,
  options?: { readonly realPath?: boolean }
) => makeSyncDir(prefix, onTestFinished, options);

export const makeSuiteDir = (prefix: string) => makeSyncDir(prefix, afterAll);
