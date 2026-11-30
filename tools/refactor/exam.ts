import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SLICE_BANDS } from "../../packages/opencode-directorate/test/architecture-graph.ts";
import { sourceRoot, tsFile } from "./ledger-check.ts";
import { commentRanges } from "./ledger-source.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const src = `${sourceRoot}/`;

const roots = new Map([
  ["feature/settings", ["gui.ts", "tui.ts", "rpc.ts"]],
  ["package", ["index.ts"]],
  ["seal", ["exclusions.ts"]],
]);

export const examSlices = ["package", ...SLICE_BANDS.keys()];

export const examSliceOf = (file: string) => {
  if (!file.startsWith(src) || !tsFile.test(file)) {
    return;
  }

  const relative = file.slice(src.length);

  return examSlices.find(
    (slice) =>
      roots.get(slice)?.includes(relative) ||
      (slice !== "package" && relative.startsWith(`${slice}/`))
  );
};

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

export const examPacket = (ref: string, slice: string, cwd = repository) => {
  if (!examSlices.includes(slice)) {
    throw new Error(`Not a Directorate slice: ${slice}`);
  }

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf-8" });

  const resolve = (revision: string) =>
    git(
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${revision}^{commit}`
    ).trim();

  const commit = resolve(ref);
  const baseline = commit === resolve("refs/tags/sem-base");

  const paths = (roots.get(slice) ?? []).map((file) => `${src}${file}`);

  if (slice !== "package") {
    paths.push(`${src}${slice}/`);
  }

  const files = git("ls-tree", "-rz", commit, "--", ...paths)
    .split("\0")
    .flatMap((entry) => {
      const tab = entry.indexOf("\t");
      const file = entry.slice(tab + 1);

      return /^100(?:644|755) blob /u.test(entry) && examSliceOf(file) === slice
        ? [file]
        : [];
    });

  if (files.length === 0) {
    throw new Error(`No TypeScript source for ${slice} at ${commit}`);
  }

  const directory = mkdtempSync(path.join(tmpdir(), "directorate-exam-"));

  try {
    for (const file of files) {
      const source = git("show", `${commit}:${file}`);

      if (!baseline && commentRanges(file, source).length > 0) {
        throw new Error(`Candidate exam source contains comments: ${file}`);
      }

      const dest = path.join(directory, file.slice(src.length));
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, baseline ? blindSource(file, source) : source);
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
