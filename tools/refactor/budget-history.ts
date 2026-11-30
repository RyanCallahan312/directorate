import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const budgetFile = "refactor/budget.json";

export const git = (cwd: string, args: readonly string[], input?: string) =>
  execFileSync("git", ["--no-replace-objects", ...args], {
    cwd,
    encoding: "utf-8",
    input,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });

const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const resolveCommit = (cwd: string, ref: string) =>
  git(cwd, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`,
  ]).trim();

const verifySeed = (cwd: string, seed: string) => {
  if (!commitId.test(seed)) {
    throw new Error(
      "Budget seed must be the full SHA of a committed foundation budget"
    );
  }

  try {
    if (resolveCommit(cwd, seed) === seed) {
      return;
    }
  } catch (error) {
    throw new Error(`Budget seed ${seed} is missing from Git`, {
      cause: error,
    });
  }

  throw new Error(`Budget seed ${seed} is not a commit`);
};

const pendingParents = (cwd: string) => {
  const file = path.resolve(
    cwd,
    git(cwd, ["rev-parse", "--git-path", "MERGE_HEAD"]).trim()
  );

  if (!existsSync(file)) {
    return [];
  }

  const refs = readFileSync(file, "utf-8").trim().split(/\s+/u);

  if (!refs.every((ref) => commitId.test(ref))) {
    throw new Error(
      "Invalid Git MERGE_HEAD: cannot verify the budget for a pending merge"
    );
  }

  return refs;
};

interface BudgetCodec<B> {
  readonly parse: (json: string) => B;
  readonly increases: (candidate: B, prior: B) => readonly string[];
}

const budgetBlobs = (cwd: string, refs: readonly string[]) => {
  const response = git(
    cwd,
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    `${refs.join("\n")}\n`
  )
    .trimEnd()
    .split("\n");

  if (response.length !== refs.length) {
    throw new Error("Incomplete budget object inventory");
  }

  return response.map((line, index) => {
    const [object, type] = line.split(" ");

    if (!object || !commitId.test(object) || type !== "blob") {
      throw new Error(`Missing or non-file budget at ${refs[index]}`);
    }

    return object;
  });
};

/**
 * A successful parent-by-parent check proves each promise is no greater than
 * any of its ancestors. Merges must honor both parents, even before committing.
 */
export const readBudgetHistory = <B>(
  cwd: string,
  seed: string,
  against: string | undefined,
  codec: BudgetCodec<B>
) => {
  verifySeed(cwd, seed);

  const head = resolveCommit(cwd, "HEAD");

  const heads = [
    ...new Set([
      head,
      ...pendingParents(cwd),
      ...(against ? [resolveCommit(cwd, against)] : []),
    ]),
  ];

  const range = git(cwd, [
    "rev-list",
    "--reverse",
    "--topo-order",
    "--parents",
    ...heads,
    `^${seed}`,
  ]).trim();

  const commits = new Map<string, readonly string[]>([[seed, []]]);

  for (const line of range === "" ? [] : range.split("\n")) {
    const [commit, ...parents] = line.split(" ");

    if (
      !commit ||
      parents.length === 0 ||
      parents.some((parent) => !commits.has(parent))
    ) {
      throw new Error(
        `Incomplete budget history at ${commit ?? "unknown commit"}: every parent must descend from seed ${seed}`
      );
    }

    commits.set(commit, parents);
  }

  for (const tip of heads) {
    if (!commits.has(tip)) {
      throw new Error(`Budget seed ${seed} is not an ancestor of ${tip}`);
    }
  }

  const indexRef = `:0:${budgetFile}`;
  const refs = [...commits.keys()].map((commit) => `${commit}:${budgetFile}`);
  const blobs = budgetBlobs(cwd, [...refs, indexRef]);
  const parsed = new Map<string, B>();

  const budgetAt = (object: string | undefined, source: string): B => {
    if (!object) {
      throw new Error(`Missing budget object at ${source}`);
    }

    if (!parsed.has(object)) {
      try {
        parsed.set(object, codec.parse(git(cwd, ["cat-file", "blob", object])));
      } catch (error) {
        throw new Error(`Invalid budget at ${source}`, { cause: error });
      }
    }

    const budget = parsed.get(object);

    if (budget === undefined) {
      throw new Error(`Missing decoded budget at ${source}`);
    }

    return budget;
  };

  const byCommit = new Map(
    [...commits.keys()].map((commit, index) => [
      commit,
      budgetAt(blobs[index], commit),
    ])
  );

  for (const [commit, parents] of commits) {
    const candidate = byCommit.get(commit);

    for (const parent of parents) {
      const prior = byCommit.get(parent);

      if (candidate === undefined || prior === undefined) {
        throw new Error(`Missing committed budget at ${commit} or ${parent}`);
      }

      if (candidate !== prior) {
        const increases = codec.increases(candidate, prior);

        if (increases.length > 0) {
          throw new Error(
            `Committed budget inflation at ${commit} relative to parent ${parent}:\n${increases.join("\n")}`
          );
        }
      }
    }
  }

  return {
    committed: heads.map((tip) => {
      const budget = byCommit.get(tip);

      if (budget === undefined) {
        throw new Error(`Missing committed budget at ${tip}`);
      }

      return budget;
    }),
    staged: budgetAt(blobs.at(-1), indexRef),
  };
};
