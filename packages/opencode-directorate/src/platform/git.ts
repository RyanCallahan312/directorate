// Directorate git and GitHub CLI access. Plugins get no process service from OpenCode, and ctx.vcs is bound to the plugin's own
// location: it cannot diff a pinned commit pair, detect renames, or read blobs, grep, log, or blame, and it empties
// patches past its size budget. Every call goes through the bounded command adapter.
import {
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { command } from "./command.ts";
import { decodeUtf8 } from "./utf8.ts";

/** A git or GitHub CLI command failed, or answered in a shape Directorate cannot read. */
class GitFailed extends Schema.TaggedError<
  GitFailed,
  { readonly brand: unique symbol }
>()("GitFailed", { message: Schema.String }) {}

/** History the review needs is not in the local repository: an unfetched ref, a parent, a merge base, a default branch. */
class MissingHistory extends Schema.TaggedError<
  MissingHistory,
  { readonly brand: unique symbol }
>()("MissingHistory", { message: Schema.String }) {}

/** A file that is there could not be read, in the working tree or at a revision. */
export class UnreadableFile extends Schema.TaggedError<
  UnreadableFile,
  { readonly brand: unique symbol }
>()("UnreadableFile", {
  path: Schema.String,
  reason: Schema.String,
  rev: Schema.optionalKey(Schema.String),
}) {
  override get message() {
    return `Cannot read ${this.path}${this.rev === undefined ? "" : ` at ${this.rev}`}: ${this.reason}`;
  }
}

/** git's answer to a yes-or-no query such as `rev-parse --is-shallow-repository`. */
const isYes = Schema.is(Schema.Literal("true"));

/** `ls-files -v` tags a skip-worktree file S, or s when it is also assume-unchanged. */
const isSkipWorktree = Schema.is(Schema.Literals(["S", "s"]));

/** The status letters git's raw and name-status records write for a changed file, other than those it never writes for a diff. */
export const ChangeCodeSchema = Schema.Literals(["A", "C", "D", "M", "R", "T"]);

/** A deleted file. */
export const isDeletion = Schema.is(ChangeCodeSchema.pick(["D"]));

/** A renamed file. */
export const isRename = Schema.is(ChangeCodeSchema.pick(["R"]));

/** A renamed or copied file: its record names the source path too. */
export const isRenameOrCopy = Schema.is(ChangeCodeSchema.pick(["R", "C"]));

/** A typechange: a file that became a symlink, or back. */
export const isTypechange = Schema.is(ChangeCodeSchema.pick(["T"]));

/** How the two ends of a merge base read in a message: the names the caller gave them, not their commits. */
const EndNamesSchema = Schema.Struct({
  base: Schema.String,
  head: Schema.String,
});

const GIT_ENV = (extra: Record<string, string> = {}) => ({
  GIT_CONFIG_PARAMETERS: "",
  GIT_EXTERNAL_DIFF: "",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_PAGER: "cat",
  ...extra,
});

const GIT_TIMEOUT = 120_000;

const lsFilesFailed = (message: string) =>
  new GitFailed({ message: `git ls-files failed: ${message}` });

const parseListing = (out: string) => {
  const extra: string[] = [];
  const flagged = [];

  for (const line of out.split("\0").filter(Boolean)) {
    if (line.startsWith("? ")) {
      extra.push(line.slice(2));
      continue;
    }

    // -v lowercases assume-unchanged tags and uses S for skip-worktree; -s adds mode and oid before the tab.
    const tag = line.slice(0, 1);
    const sparse = isSkipWorktree(tag);
    const tab = line.indexOf("\t");
    const [mode, oid] = line.slice(2, tab).split(" ");

    if (sparse || tag !== tag.toUpperCase()) {
      flagged.push({
        indexed: `${mode} ${oid}`,
        path: line.slice(tab + 1),
        sparse,
      });
    }
  }

  return { extra, flagged };
};

/** A pull request as `gh pr view --json` describes it: its two ends by name and commit. */
const PullRequestSchema = Schema.Struct({
  baseRefName: Schema.String,
  baseRefOid: Schema.String,
  headRefName: Schema.String,
  headRefOid: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
});

export type PullRequest = typeof PullRequestSchema.Type;

const decodePr = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PullRequestSchema)
);

const make = Effect.gen(function* make() {
  const spawner = yield* ChildProcessSpawner;

  const exec = (
    name: string,
    args: readonly string[],
    options: Parameters<typeof command>[2]
  ) =>
    command(name, args, options).pipe(
      Effect.provideService(ChildProcessSpawner, spawner)
    );

  const execGit = (
    repo: string,
    args: readonly string[],
    env: Record<string, string> = {}
  ) =>
    exec(
      "git",
      [
        "-c",
        "core.quotepath=off",
        "-c",
        "diff.suppressBlankEmpty=false",
        "-c",
        "diff.submodule=short",
        "-C",
        repo,
        ...args,
      ],
      { env: GIT_ENV(env), timeout: GIT_TIMEOUT }
    );

  /** git's stdout; a nonzero exit fails unless it is listed in `ok`. */
  const run = Effect.fn("Git.run")(function* run(
    repo: string,
    args: readonly string[],
    ok: readonly number[] = [0],
    env: Record<string, string> = {}
  ) {
    const output = yield* execGit(repo, args, env).pipe(
      Effect.catch((error) =>
        error.stdout !== undefined &&
        Predicate.isNumber(error.code) &&
        ok.includes(error.code)
          ? Effect.succeed(error.stdout)
          : Effect.fail(
              new GitFailed({
                message: `git ${args[0]} failed: ${error.message}`,
              })
            )
      )
    );

    return decodeUtf8(output);
  });

  /** `run` with extra environment for git, succeeding only on exit 0. */
  const runWithEnv = (
    repo: string,
    args: readonly string[],
    env: Record<string, string>
  ) => run(repo, args, [0], env);

  /** A file's bytes at a revision, or undefined when the revision has no such file (git exits 128). Anything else fails. */
  const blob = (repo: string, rev: string, path: string) =>
    exec("git", ["-C", repo, "cat-file", "blob", `${rev}:${path}`], {
      env: GIT_ENV(),
      timeout: 120_000,
    }).pipe(
      Effect.result,
      Effect.flatMap(
        Result.match({
          onFailure: (err) =>
            err.code === 128
              ? Effect.undefined
              : Effect.fail(
                  new UnreadableFile({
                    path,
                    reason: err.message,
                    rev: rev.slice(0, 10),
                  })
                ),
          onSuccess: Effect.succeed,
        })
      )
    );

  const check = (repo: string, args: string[]) =>
    run(repo, args).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    );

  const hasCommit = (repo: string, oid: string) =>
    check(repo, ["cat-file", "-e", `${oid}^{commit}`]);

  const isIgnored = (repo: string, p: string) =>
    // check-ignore checks a pathname and rejects Git's literal pathspec flag.
    runWithEnv(repo, ["check-ignore", "-q", "--", p], {
      GIT_LITERAL_PATHSPECS: "0",
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    );

  const indexMode = (repo: string, path: string) =>
    run(repo, ["ls-files", "--stage", "-z", "--", path]).pipe(
      Effect.map(
        (out) => /^(?<mode>\d+) [0-9a-f]+ 0\t/u.exec(out)?.groups?.mode
      )
    );

  const root = (dir: string) =>
    run(dir, ["rev-parse", "--show-toplevel"]).pipe(
      Effect.map((out) => out.trim())
    );

  /**
   * The top of the work tree holding `dir`, or none when git says `dir` is not in a repository (exit 128, read in the C
   * locale). Anything else, such as a timeout, a missing git, or an unreadable directory, fails as `root` does.
   */
  const rootOption = (dir: string) =>
    exec("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      env: GIT_ENV({ LC_ALL: "C" }),
      timeout: 120_000,
    }).pipe(
      Effect.map((out) => Option.some(decodeUtf8(out).trim())),
      Effect.catchIf(
        (error) =>
          error.code === 128 && error.message.includes("not a git repository"),
        () => Effect.succeed(Option.none<string>())
      ),
      Effect.mapError(
        (cause) =>
          new GitFailed({ message: `git rev-parse failed: ${cause.message}` })
      )
    );

  /**
   * The empty tree in this repository's object format (its id differs between SHA-1 and SHA-256 repositories). It is the
   * base of a root commit, and stands in for HEAD before the first commit.
   */
  const emptyTree = (repo: string) =>
    run(repo, ["hash-object", "-t", "tree", "--stdin"]).pipe(
      Effect.map((out) => out.trim())
    );

  const worktrees = (repo: string) =>
    runWithEnv(repo, ["worktree", "list", "--porcelain", "-z"], {
      LC_ALL: "C",
    }).pipe(
      Effect.map((out) => out.split("\0")),
      Effect.catchIf(
        (error) => error.message.includes("unknown switch `z'"),
        () =>
          run(repo, ["worktree", "list", "--porcelain"]).pipe(
            Effect.map((out) => out.split(/\r?\n/u))
          )
      ),
      Effect.map((fields) =>
        fields
          .filter((field) => field.startsWith("worktree "))
          .map((field) => field.slice("worktree ".length))
      )
    );

  /** The commit `rev` names, or else the empty tree. */
  const commitOrEmpty = Effect.fnUntraced(function* commitOrEmpty(
    repo: string,
    rev: string
  ) {
    return (
      (yield* run(repo, ["rev-parse", "--verify", "-q", rev], [0, 1])).trim() ||
      (yield* emptyTree(repo))
    );
  });

  const revParse = Effect.fn("Git.revParse")(function* revParse(
    repo: string,
    ref: string
  ) {
    const out = (yield* run(
      repo,
      ["rev-parse", "--verify", "-q", "--end-of-options", `${ref}^{commit}`],
      [0, 1]
    )).trim();

    if (!out) {
      return yield* new MissingHistory({
        message: `Cannot resolve ${ref} to a commit. Ask the user to fetch it (for example \`git fetch origin ${ref}\`), then seal again.`,
      });
    }

    return out;
  });

  /** Reads the actual first parent: revision traversal treats shallow boundary commits as roots. */
  const parentOf = Effect.fn("Git.parentOf")(function* parentOf(
    repo: string,
    commit: string
  ) {
    const [, firstHeader] = (yield* run(repo, [
      "cat-file",
      "commit",
      commit,
    ])).split("\n", 2);

    if (!firstHeader?.startsWith("parent ")) {
      return yield* emptyTree(repo);
    }

    const parent = firstHeader.slice("parent ".length);

    if (!(yield* hasCommit(repo, parent))) {
      return yield* new MissingHistory({
        message: `Cannot review commit ${commit.slice(0, 10)}: its first parent is not available. Deepen the clone's history and seal again.`,
      });
    }

    return parent;
  });

  const defaultBranch = Effect.fn("Git.defaultBranch")(function* defaultBranch(
    repo: string
  ) {
    const sym = (yield* run(
      repo,
      ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"],
      [0, 1]
    )).trim();

    if (sym) {
      return sym;
    }

    for (const b of ["origin/main", "origin/master", "main", "master"]) {
      if (
        (yield* run(
          repo,
          ["rev-parse", "--verify", "-q", `${b}^{commit}`],
          [0, 1]
        )).trim()
      ) {
        return b;
      }
    }

    return yield* new MissingHistory({
      message:
        "Cannot find the default branch (no origin/HEAD, main, or master). Ask the user which base to review against.",
    });
  });

  /**
   * The merge base of two fetched commits. Without one (a shallow clone missing the shared history, or unrelated
   * histories) this fails rather than standing in a tip: a two-tip diff is not the change the branch made.
   */
  const mergeBase = Effect.fn("Git.mergeBase")(function* mergeBase(
    repo: string,
    base: string,
    head: string,
    labels?: typeof EndNamesSchema.Type
  ) {
    const mb = (yield* run(repo, ["merge-base", base, head], [0, 1])).trim();

    if (mb) {
      return mb;
    }

    const shallow = isYes(
      (yield* run(repo, ["rev-parse", "--is-shallow-repository"])).trim()
    );

    const [b, h] = [labels?.base ?? base, labels?.head ?? head];

    return yield* new MissingHistory({
      message: shallow
        ? `Cannot find the merge base of ${b} and ${h}: this shallow clone lacks their shared history. Ask the user to deepen it (\`git fetch --deepen=<n>\` or \`git fetch --unshallow\`), then seal again.`
        : `${b} and ${h} share no history (no merge base). Ask the user which base to review against.`,
    });
  });

  /** Untracked files that .gitignore does not exclude. */
  const untracked = (repo: string, paths?: readonly string[]) =>
    run(repo, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ...(paths ?? []),
    ]).pipe(Effect.map((out) => out.split("\0").filter(Boolean)));

  const worktreeListing = Effect.fnUntraced(
    function* worktreeListing(repo: string, paths?: readonly string[]) {
      const combined = yield* Effect.result(
        execGit(repo, [
          "ls-files",
          "--cached",
          "--others",
          "--exclude-standard",
          "-v",
          "-s",
          "-z",
          "--",
          ...(paths ?? []),
        ])
      );

      if (Result.isSuccess(combined)) {
        return parseListing(decodeUtf8(combined.success));
      }

      if (!combined.failure.stdoutExceeded) {
        return yield* lsFilesFailed(combined.failure.message);
      }

      // The combined stream may exceed one cap even when the original streams fit independently.
      return yield* Effect.all(
        {
          extra: untracked(repo, paths),
          flagged: run(repo, [
            "ls-files",
            "-v",
            "-s",
            "-z",
            "--",
            ...(paths ?? []),
          ]).pipe(Effect.map((out) => parseListing(out).flagged)),
        },
        { concurrency: 2 }
      );
    },
    // Retrying the listing must not restart its deadline.
    (effect) =>
      Effect.timeoutOrElse(effect, {
        duration: GIT_TIMEOUT,
        orElse: () =>
          Effect.fail(lsFilesFailed(`timed out after ${GIT_TIMEOUT / 1000}s`)),
      })
  );

  /**
   * Untracked files and tracked files whose flags hide changes from git's diff. Git trusts assume-unchanged and
   * skip-worktree, so it never lists a working edit and lists a staged one even if the working bytes are back at `base`.
   * Such a file's working bytes differ from `base`, or its index entry does. An absent skip-worktree file is a sparse
   * checkout, not a deletion.
   */
  const listedWorktree = Effect.fnUntraced(function* listedWorktree(
    repo: string,
    base: string,
    paths?: readonly string[]
  ) {
    const { extra, flagged } = yield* worktreeListing(repo, paths);

    if (!flagged.length) {
      return { extra, hidden: [] };
    }

    // Each record is `mode type oid`, a tab, and the path.
    const baseEntries = new Map(
      (yield* run(repo, [
        "ls-tree",
        "-z",
        base,
        "--",
        ...flagged.map((f) => f.path),
      ]))
        .split("\0")
        .filter(Boolean)
        .map((line) => {
          const tab = line.indexOf("\t");
          const [mode, , oid] = line.slice(0, tab).split(" ");

          return [line.slice(tab + 1), { mode, oid }];
        })
    );

    const changed = yield* Effect.filter(
      flagged,
      ({ indexed, path, sparse }) =>
        // hash-object hashes the file as `git add` would store it; it exits 128 when the file is missing.
        run(repo, ["hash-object", "--", path], [0, 128]).pipe(
          Effect.map((out) => {
            const oid = out.trim();
            const at = baseEntries.get(path);

            if (!oid) {
              return !sparse;
            }

            return oid !== at?.oid || indexed !== `${at.mode} ${at.oid}`;
          })
        ),
      { concurrency: 8 }
    );

    return { extra, hidden: [...new Set(changed.map((f) => f.path))] };
  });

  /**
   * How the working tree differs from `base`, as the post-image the diff describes: every changed path; those `gone` from it,
   * which git's diff deletes even where an ignored working copy remains (a path removed from the index is part of the
   * post-image only while it is untracked and not ignored); and those whose git patch is `hidden` or misread.
   */
  const changes = Effect.fn("Git.changes")(function* changes(
    repo: string,
    base: string,
    paths?: readonly string[]
  ) {
    const [tracked, { extra, hidden }] = yield* Effect.all(
      [
        run(repo, [
          "diff",
          "--name-status",
          "-z",
          "--no-renames",
          base,
          "--",
          ...(paths ?? []),
        ]),
        listedWorktree(repo, base, paths),
      ],
      { concurrency: 2 }
    );

    // Without renames, each record is a status and one path.
    const fields = tracked.split("\0");
    const diffed: string[] = [];
    const deleted: string[] = [];

    for (let i = 0; i + 1 < fields.length; i += 2) {
      diffed.push(fields[i + 1] ?? "");

      if (isDeletion(fields[i])) {
        deleted.push(fields[i + 1] ?? "");
      }
    }

    const listed = new Set(extra);

    return {
      gone: new Set(deleted.filter((p) => !listed.has(p))),
      hidden,
      names: [...new Set([...diffed, ...extra, ...hidden])]
        .filter(Boolean)
        .toSorted(),
    };
  });

  /** Tracked and untracked paths that differ from `base` in the working tree. */
  const changedNames = (
    repo: string,
    base: string,
    paths?: readonly string[]
  ) => changes(repo, base, paths).pipe(Effect.map((c) => c.names));

  const diffNames = (repo: string, a: string, b: string) =>
    a === b
      ? Effect.succeed([])
      : run(repo, ["diff", "--name-only", "-z", "--no-renames", a, b]).pipe(
          Effect.map((out) => out.split("\0").filter(Boolean))
        );

  const gh = (repo: string, args: string[]) =>
    exec("gh", args, { cwd: repo, timeout: 30_000 }).pipe(
      Effect.map(decodeUtf8),
      Effect.mapError(
        (cause) =>
          new GitFailed({
            message: cause.notInstalled
              ? "gh CLI not found; PR targets need GitHub CLI."
              : `gh ${args[0]} failed: ${cause.message}`,
          })
      )
    );

  /** A PR's metadata from GitHub, and whether each end is fetched. */
  const pr = Effect.fn("Git.pr")(function* pr(repo: string, id: string) {
    const response = yield* gh(repo, [
      "pr",
      "view",
      id,
      "--json",
      "number,title,url,headRefOid,baseRefOid,baseRefName,headRefName",
    ]);

    const meta = yield* decodePr(response).pipe(
      Effect.mapError(
        () => new GitFailed({ message: "Invalid GitHub CLI response." })
      )
    );

    const [headFetched, baseFetched] = yield* Effect.all(
      [hasCommit(repo, meta.headRefOid), hasCommit(repo, meta.baseRefOid)],
      { concurrency: 2 }
    );

    return { ...meta, baseFetched, headFetched };
  });

  return {
    blob,
    changedNames,
    changes,
    defaultBranch,
    diffNames,
    hasCommit,
    /** HEAD, or the empty tree in a repository with no commits yet. */
    head: (repo: string) => commitOrEmpty(repo, "HEAD"),
    indexMode,
    isIgnored,
    mergeBase,
    parentOf,
    pr,
    revParse,
    root,
    rootOption,
    run,
    untracked,
    worktrees,
  };
});

export class Git extends Context.Service<Git, Effect.Success<typeof make>>()(
  "directorate/Git"
) {
  static readonly layer = Layer.effect(Git, make);
}
