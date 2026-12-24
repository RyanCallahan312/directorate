import { Context, Duration, Effect, Layer, Result, Schema } from "effect";

import { isChildStdoutOverflow } from "#platform/command.ts";
import { GIT_TIMEOUT, GitCommands, GitFailed } from "#platform/git/command.ts";
import { decodeUtf8 } from "#platform/utf8.ts";

const isSkipWorktree = Schema.is(Schema.Literals(["S", "s"]));

export const ChangeCodeSchema = Schema.Literals(["A", "C", "D", "M", "R", "T"]);

export const isDeletion = Schema.is(ChangeCodeSchema.pick(["D"]));

export const isRename = Schema.is(ChangeCodeSchema.pick(["R"]));

export const isRenameOrCopy = Schema.is(ChangeCodeSchema.pick(["R", "C"]));

export const isTypechange = Schema.is(ChangeCodeSchema.pick(["T"]));

const FlaggedIndexEntrySchema = Schema.Struct({
  indexed: Schema.String,
  path: Schema.String,
  sparse: Schema.Boolean,
});

const listingFields = (out: string) => out.split("\0").filter(Boolean);

const parseListing = (out: string) => {
  const additionalUntracked: string[] = [];
  const flagged: (typeof FlaggedIndexEntrySchema.Type)[] = [];

  for (const line of listingFields(out)) {
    if (line.startsWith("? ")) {
      additionalUntracked.push(line.slice(2));
      continue;
    }

    const tag = line.slice(0, 1);
    const sparse = isSkipWorktree(tag);

    if (sparse || tag !== tag.toUpperCase()) {
      const tab = line.indexOf("\t");
      const [mode, oid] = line.slice(2, tab).split(" ");

      flagged.push({
        indexed: `${mode} ${oid}`,
        path: line.slice(tab + 1),
        sparse,
      });
    }
  }

  return { additionalUntracked, flagged };
};

const lsFilesFailed = (message: string) =>
  new GitFailed({ message: `git ls-files failed: ${message}` });

const baseTreeEntries = (out: string) =>
  new Map(
    listingFields(out).map((line) => {
      const tab = line.indexOf("\t");
      const [mode, , oid] = line.slice(0, tab).split(" ");

      return [line.slice(tab + 1), { mode, oid }] as const;
    })
  );

const differsFromBase = (
  entry: typeof FlaggedIndexEntrySchema.Type,
  live: string,
  base: ReturnType<typeof baseTreeEntries>
) => {
  const oid = live.trim();
  const at = base.get(entry.path);

  if (!oid) {
    return !entry.sparse;
  }

  return oid !== at?.oid || entry.indexed !== `${at.mode} ${at.oid}`;
};

const make = Effect.gen(function* make() {
  const git = yield* GitCommands;

  const listUnignoredUntracked = (repo: string, paths?: readonly string[]) => {
    const pathArgs = paths ?? [];

    return git
      .run(repo, [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ...pathArgs,
      ])
      .pipe(Effect.map(listingFields));
  };

  const splitListing = (repo: string, paths?: readonly string[]) => {
    const pathArgs = paths ?? [];

    return Effect.all(
      {
        additionalUntracked: listUnignoredUntracked(repo, paths),
        flagged: git
          .run(repo, ["ls-files", "-v", "-s", "-z", "--", ...pathArgs])
          .pipe(Effect.map((out) => parseListing(out).flagged)),
      },
      { concurrency: 2 }
    );
  };

  const worktreeListing = Effect.fnUntraced(
    function* worktreeListing(
      repo: string,
      paths: readonly string[] | undefined,
      untracked: boolean
    ) {
      const untrackedArgs = untracked ? ["--others", "--exclude-standard"] : [];

      const pathArgs = paths ?? [];

      const combined = yield* Effect.result(
        git.execGit(repo, [
          "ls-files",
          "--cached",
          ...untrackedArgs,
          "-v",
          "-s",
          "-z",
          "--",
          ...pathArgs,
        ])
      );

      if (Result.isSuccess(combined)) {
        return parseListing(decodeUtf8(combined.success));
      }

      if (!untracked || !isChildStdoutOverflow(combined.failure)) {
        return yield* lsFilesFailed(combined.failure.message);
      }

      return yield* splitListing(repo, paths);
    },
    (effect) =>
      Effect.timeoutOrElse(effect, {
        duration: GIT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            lsFilesFailed(`timed out after ${Duration.toSeconds(GIT_TIMEOUT)}s`)
          ),
      })
  );

  const listedWorktree = Effect.fnUntraced(function* listedWorktree(
    repo: string,
    base: string | undefined,
    paths: readonly string[] | undefined,
    untracked: boolean
  ) {
    const { additionalUntracked, flagged } = yield* worktreeListing(
      repo,
      paths,
      untracked
    );

    if (!flagged.length) {
      return { additionalUntracked, hidden: [] };
    }

    const entries =
      base === undefined
        ? new Map(
            flagged.map((f) => {
              const [mode = "", oid = ""] = f.indexed.split(" ");

              return [f.path, { mode, oid }] as const;
            })
          )
        : baseTreeEntries(
            yield* git.run(repo, [
              "ls-tree",
              "-z",
              base,
              "--",
              ...flagged.map((f) => f.path),
            ])
          );

    const changed = yield* Effect.filter(
      flagged,
      (entry) =>
        git
          .run(repo, ["hash-object", "--", entry.path], [0, 128])
          .pipe(Effect.map((out) => differsFromBase(entry, out, entries))),
      { concurrency: 8 }
    );

    return {
      additionalUntracked,
      hidden: [...new Set(changed.map((f) => f.path))],
    };
  });

  const postImageChanges = (
    tracked: string,
    {
      additionalUntracked,
      hidden,
    }: Effect.Success<ReturnType<typeof listedWorktree>>
  ) => {
    const fields = tracked.split("\0");
    const diffed: string[] = [];
    const deleted: string[] = [];

    for (let i = 0; i + 1 < fields.length; i += 2) {
      diffed.push(fields[i + 1] ?? "");

      if (isDeletion(fields[i])) {
        deleted.push(fields[i + 1] ?? "");
      }
    }

    const untrackedReplacements = new Set(additionalUntracked);

    return {
      gone: new Set(deleted.filter((path) => !untrackedReplacements.has(path))),
      hidden,
      names: [...new Set([...diffed, ...additionalUntracked, ...hidden])]
        .filter(Boolean)
        .toSorted(),
    };
  };

  const changes = Effect.fn("Git.changes")(function* changes(
    repo: string,
    base: string | undefined,
    paths?: readonly string[],
    includeUntracked?: boolean
  ) {
    const baseArgs = base === undefined ? [] : [base];
    const pathArgs = paths ?? [];

    const [tracked, listing] = yield* Effect.all(
      [
        git.run(repo, [
          "diff",
          "--name-status",
          "-z",
          "--no-renames",
          ...baseArgs,
          "--",
          ...pathArgs,
        ]),
        listedWorktree(repo, base, paths, includeUntracked ?? true),
      ],
      { concurrency: 2 }
    );

    return postImageChanges(tracked, listing);
  });

  const diffNames = (repo: string, a: string, b: string) =>
    a === b
      ? Effect.succeed([])
      : git
          .run(repo, ["diff", "--name-only", "-z", "--no-renames", a, b])
          .pipe(Effect.map(listingFields));

  return {
    changes,
    diffNames,
    untracked: listUnignoredUntracked,
  };
});

export class GitListing extends Context.Service<
  GitListing,
  Effect.Success<typeof make>
>()("directorate/GitListing") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}
