import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";

import { trackTemplateCopy } from "./cached-git-spawner.ts";

/** Match a copied index's stat records to the worktree before sparse checkout. */
export const refreshFixtureIndex = (dir: string) => {
  execFileSync("git", ["-C", dir, "update-index", "-q", "--refresh"], {
    stdio: "pipe",
  });
};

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

const sharedTemplate = (
  cacheDir: string,
  key: string,
  setup: (dir: string) => void
) => {
  const hash = new Bun.CryptoHasher("sha256").update(key).digest("hex");
  const template = path.join(cacheDir, hash);

  if (existsSync(template)) {
    return template;
  }

  const seed = mkdtempSync(`${template}-`);

  try {
    setup(seed);

    try {
      renameSync(seed, template);
    } catch (error) {
      if (!existsSync(template)) {
        throw error;
      }
    }
  } finally {
    rmSync(seed, { force: true, recursive: true });
  }

  return template;
};

/** Callers always receive independent copies of the worktree and .git. */
export const repoTemplate = (
  newDir: () => string,
  setup: (dir: string) => void,
  key = setup.toString()
) => {
  let template: string | undefined;

  return (): string => {
    if (template === undefined) {
      const cacheDir = process.env["DIRECTORATE_TEMPLATE_CACHE_DIR"];

      if (cacheDir === undefined) {
        const seed = newDir();
        setup(seed);
        template = seed;
      } else {
        template = sharedTemplate(cacheDir, key, setup);
      }
    }

    const dir = newDir();
    cpSync(template, dir, { recursive: true, verbatimSymlinks: true });
    trackTemplateCopy(template, dir);

    return dir;
  };
};
