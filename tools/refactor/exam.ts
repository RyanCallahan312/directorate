import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SLICE_BANDS } from "../../packages/opencode-directorate/test/architecture-graph.ts";
import { commentRanges } from "./ledger-source.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const src = "packages/opencode-directorate/src/";

const roots = new Map([
  ["feature/settings", ["gui.ts", "tui.ts", "rpc.ts"]],
  ["package", ["index.ts"]],
  ["seal", ["exclusions.ts"]],
]);

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf-8" });

export const blindSource = (file: string, source: string) => {
  const pieces = [];
  let copied = 0;

  for (const { start, end } of commentRanges(file, source)) {
    pieces.push(
      source.slice(copied, start),
      source
        .slice(start, end)
        .replaceAll(/[^\r\n\u2028\u2029]+/gu, (run) => " ".repeat(run.length))
    );
    copied = end;
  }

  return pieces.join("") + source.slice(copied);
};

export const examPacket = (ref: string, slice: string) => {
  if (slice !== "package" && !SLICE_BANDS.has(slice)) {
    throw new Error(`Not a Directorate slice: ${slice}`);
  }

  const commit = git(
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`
  ).trim();

  const paths = (roots.get(slice) ?? []).map((file) => `${src}${file}`);

  if (slice !== "package") {
    paths.push(`${src}${slice}/`);
  }

  const files = git("ls-tree", "-rz", "--name-only", commit, "--", ...paths)
    .split("\0")
    .filter((file) => file.endsWith(".ts"));

  if (files.length === 0) {
    throw new Error(`No TypeScript source for ${slice} at ${commit}`);
  }

  const directory = mkdtempSync(path.join(tmpdir(), "directorate-exam-"));

  try {
    for (const file of files) {
      const dest = path.join(directory, file.slice(src.length));
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, blindSource(file, git("show", `${commit}:${file}`)));
    }
  } catch (error) {
    rmSync(directory, { force: true, recursive: true });
    throw error;
  }

  return { commit, directory, modules: files.length, slice };
};

if (import.meta.main) {
  const [ref, slice] = process.argv.slice(2);

  if (!(ref && slice) || process.argv.length !== 4) {
    throw new Error("Usage: node tools/refactor/exam.ts <git-ref> <slice>");
  }

  console.log(JSON.stringify(examPacket(ref, slice)));
}
