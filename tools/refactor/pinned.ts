import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const gitText = (root: string, args: readonly string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf-8" });

export const resolveSemBase = (root: string) =>
  gitText(root, [
    "rev-parse",
    "--verify",
    "refs/tags/sem-base^{commit}",
  ]).trim();

// Read the committed tree and configuration, reusing only the frozen install.
export const withPinnedTree = async <T>(
  root: string,
  commit: string,
  read: (snapshot: string) => T | Promise<T>
): Promise<T> => {
  const snapshot = realpathSync(
    mkdtempSync(path.join(tmpdir(), "directorate-sem-base-"))
  );

  try {
    const archive = execFileSync("git", ["archive", commit], {
      cwd: root,
      maxBuffer: 32 * 1024 * 1024,
    });

    execFileSync("tar", ["-xf", "-", "-C", snapshot], { input: archive });

    for (const directory of [
      "node_modules",
      "packages/opencode-directorate/node_modules",
    ]) {
      const installed = path.join(root, directory);

      if (existsSync(installed)) {
        symlinkSync(installed, path.join(snapshot, directory), "dir");
      }
    }

    return await read(snapshot);
  } finally {
    rmSync(snapshot, { force: true, recursive: true });
  }
};
