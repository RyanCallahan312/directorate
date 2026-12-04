import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  readFileSync,
} from "node:fs";
import path from "node:path";

import { trackTemplateCopy } from "./cached-git-spawner.ts";

/** Only for fresh, private fixture directories, never bare repos or linked worktrees. */
export const initFixtureRepo = (dir: string, objectFormat?: "sha256") => {
  const gitDir = path.join(dir, ".git");
  const config = path.join(gitDir, "config");

  if (existsSync(gitDir)) {
    throw new Error(`Fixture Git directory already exists at ${gitDir}`);
  }

  const formatArgs =
    objectFormat === undefined ? [] : [`--object-format=${objectFormat}`];

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });

  git("init", "--template=", "-q", "-b", "main", ...formatArgs);

  if (!lstatSync(gitDir).isDirectory() || !lstatSync(config).isFile()) {
    throw new Error(`Expected a fixture's own Git config at ${config}`);
  }

  // Let Git replace existing values if a nondefault init template might preseed them.
  if (
    /name|email|autocrlf|gpgsign|include|\\/iu.test(
      readFileSync(config, "utf-8")
    )
  ) {
    if (objectFormat === undefined) {
      git("config", "core.autocrlf", "false");
    }

    git("config", "commit.gpgsign", "false");
    git("config", "tag.gpgsign", "false");
    git("config", "user.email", "t@e.com");
    git("config", "user.name", "t");

    return;
  }

  // Keep init's filesystem and object-format defaults; the SHA-256 fixture only sets identity and disables signing.
  const lineEndings =
    objectFormat === undefined ? "[core]\n\tautocrlf = false\n" : "";

  appendFileSync(
    config,
    `\n${lineEndings}[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n[user]\n\tname = t\n\temail = t@e.com\n`
  );
};

/** Each test worker seeds once; callers get independent copies of the worktree and .git. */
export const repoTemplate = (
  newDir: () => string,
  setup: (dir: string) => void
) => {
  let template: string | undefined;

  return (): string => {
    if (template === undefined) {
      const seed = newDir();
      setup(seed);
      template = seed;
    }

    const dir = newDir();
    cpSync(template, dir, { recursive: true, verbatimSymlinks: true });
    trackTemplateCopy(template, dir);

    return dir;
  };
};
