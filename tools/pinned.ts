import { execFileSync } from "node:child_process";

export const gitText = (root: string, args: readonly string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf-8" });

export const resolveSemBase = (root: string) =>
  gitText(root, [
    "rev-parse",
    "--verify",
    "refs/tags/sem-base^{commit}",
  ]).trim();
