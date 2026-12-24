import { Context, Duration, Effect, Layer, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import {
  childCommandRunner,
  isChildExecutableNotFound,
} from "#platform/command.ts";
import { GitCommands, GitFailed } from "#platform/git/command.ts";
import { decodeUtf8 } from "#platform/utf8.ts";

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

const decodePr = Schema.decodeUnknownOption(
  Schema.fromJsonString(PullRequestSchema)
);

const GITHUB_TIMEOUT = Duration.seconds(30);

const make = Effect.gen(function* make() {
  const runChildCommand = childCommandRunner(yield* ChildProcessSpawner);
  const git = yield* GitCommands;

  const gh = (repo: string, args: string[]) =>
    runChildCommand("gh", args, { cwd: repo, timeout: GITHUB_TIMEOUT }).pipe(
      Effect.map(decodeUtf8),
      Effect.mapError(
        (cause) =>
          new GitFailed({
            message: isChildExecutableNotFound(cause)
              ? "gh CLI not found; PR targets need GitHub CLI."
              : `gh ${args[0]} failed: ${cause.message}`,
          })
      )
    );

  const pr = Effect.fn("Git.pr")(function* pr(repo: string, id: string) {
    const response = yield* gh(repo, [
      "pr",
      "view",
      id,
      "--json",
      "number,title,url,headRefOid,baseRefOid,baseRefName,headRefName",
    ]);

    // Why: A schema diagnostic can contain the original CLI response.
    const meta = yield* Effect.fromOption(
      decodePr(response),
      () => new GitFailed({ message: "Invalid GitHub CLI response." })
    );

    const [headFetched, baseFetched] = yield* Effect.all(
      [
        git.hasCommit(repo, meta.headRefOid),
        git.hasCommit(repo, meta.baseRefOid),
      ],
      { concurrency: 2 }
    );

    return { ...meta, baseFetched, headFetched };
  });

  return { pr };
});

export class GitHub extends Context.Service<
  GitHub,
  Effect.Success<typeof make>
>()("directorate/GitHub") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}
