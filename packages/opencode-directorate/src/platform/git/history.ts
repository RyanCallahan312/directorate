import { Context, Effect, Layer, Schema } from "effect";

import { GitCommands } from "#platform/git/command.ts";

class MissingHistory extends Schema.TaggedError<
  MissingHistory,
  { readonly brand: unique symbol }
>()("MissingHistory", { message: Schema.String }) {}

const isShallow = Schema.is(Schema.Literal("true"));

const EndNamesSchema = Schema.Struct({
  base: Schema.String,
  head: Schema.String,
});

const emptyTree = (repo: string) =>
  GitCommands.use((git) =>
    git
      .run(repo, ["hash-object", "-t", "tree", "--stdin"])
      .pipe(Effect.map((out) => out.trim()))
  );

const worktrees = (repo: string) =>
  GitCommands.use((git) =>
    git
      .runWithEnv(repo, ["worktree", "list", "--porcelain", "-z"], {
        LC_ALL: "C",
      })
      .pipe(
        Effect.map((out) => out.split("\0")),
        Effect.catchIf(
          (error) => error.message.includes("unknown switch `z'"),
          () =>
            git
              .run(repo, ["worktree", "list", "--porcelain"])
              .pipe(Effect.map((out) => out.split(/\r?\n/u)))
        ),
        Effect.map((fields) =>
          fields
            .filter((field) => field.startsWith("worktree "))
            .map((field) => field.slice("worktree ".length))
        )
      )
  );

const head = Effect.fnUntraced(function* head(repo: string) {
  const git = yield* GitCommands;

  return (
    (yield* git.run(
      repo,
      ["rev-parse", "--verify", "-q", "HEAD"],
      [0, 1]
    )).trim() || (yield* emptyTree(repo))
  );
});

const revParse = Effect.fn("Git.revParse")(function* revParse(
  repo: string,
  ref: string
) {
  const git = yield* GitCommands;

  const out = (yield* git.run(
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

const parentOf = Effect.fn("Git.parentOf")(function* parentOf(
  repo: string,
  commit: string
) {
  const git = yield* GitCommands;

  const [, firstHeader] = (yield* git.run(repo, [
    "cat-file",
    "commit",
    commit,
  ])).split("\n", 2);

  if (!firstHeader?.startsWith("parent ")) {
    return yield* emptyTree(repo);
  }

  const parent = firstHeader.slice("parent ".length);

  if (!(yield* git.hasCommit(repo, parent))) {
    return yield* new MissingHistory({
      message: `Cannot review commit ${commit.slice(0, 10)}: its first parent is not available. Deepen the clone's history and seal again.`,
    });
  }

  return parent;
});

const defaultBranch = Effect.fn("Git.defaultBranch")(function* defaultBranch(
  repo: string
) {
  const git = yield* GitCommands;

  const sym = (yield* git.run(
    repo,
    ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"],
    [0, 1]
  )).trim();

  if (sym) {
    return sym;
  }

  for (const b of ["origin/main", "origin/master", "main", "master"]) {
    if (
      (yield* git.run(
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

const mergeBase = Effect.fn("Git.mergeBase")(function* mergeBase(
  repo: string,
  base: string,
  headCommit: string,
  labels?: typeof EndNamesSchema.Type
) {
  const git = yield* GitCommands;

  const mb = (yield* git.run(
    repo,
    ["merge-base", base, headCommit],
    [0, 1]
  )).trim();

  if (mb) {
    return mb;
  }

  const shallow = isShallow(
    (yield* git.run(repo, ["rev-parse", "--is-shallow-repository"])).trim()
  );

  const [b, h] = [labels?.base ?? base, labels?.head ?? headCommit];

  return yield* new MissingHistory({
    message: shallow
      ? `Cannot find the merge base of ${b} and ${h}: this shallow clone lacks their shared history. Ask the user to deepen it (\`git fetch --deepen=<n>\` or \`git fetch --unshallow\`), then seal again.`
      : `${b} and ${h} share no history (no merge base). Ask the user which base to review against.`,
  });
});

const make = Effect.gen(function* make() {
  const commands = yield* GitCommands;
  const provide = Effect.provideService(GitCommands, commands);

  return {
    defaultBranch: (repo: string) => defaultBranch(repo).pipe(provide),
    head: (repo: string) => head(repo).pipe(provide),
    mergeBase: (...args: Parameters<typeof mergeBase>) =>
      mergeBase(...args).pipe(provide),
    parentOf: (...args: Parameters<typeof parentOf>) =>
      parentOf(...args).pipe(provide),
    revParse: (...args: Parameters<typeof revParse>) =>
      revParse(...args).pipe(provide),
    worktrees: (repo: string) => worktrees(repo).pipe(provide),
  };
});

export class GitHistory extends Context.Service<
  GitHistory,
  Effect.Success<typeof make>
>()("directorate/GitHistory") {
  static readonly layer = Layer.effect(GitHistory, make);
}
