import { Context, Duration, Effect, Layer, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import {
  isChildExecutableNotFound,
  runChildCommand,
} from "#platform/command.ts";
import { GitCommands, GitFailed } from "#platform/git-command.ts";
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

const decodePr = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PullRequestSchema)
);

const GITHUB_TIMEOUT = Duration.seconds(30);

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
  const git = yield* GitCommands;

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
    [
      git.hasCommit(repo, meta.headRefOid),
      git.hasCommit(repo, meta.baseRefOid),
    ],
    { concurrency: 2 }
  );

  return { ...meta, baseFetched, headFetched };
});

const make = Effect.gen(function* make() {
  const services = yield* Effect.context<
    ChildProcessSpawner | GitCommands
  >().pipe(Effect.map(Context.pick(ChildProcessSpawner, GitCommands)));

  return {
    pr: (repo: string, id: string) =>
      pr(repo, id).pipe(Effect.provideContext(services)),
  };
});

export class GitHub extends Context.Service<
  GitHub,
  Effect.Success<typeof make>
>()("directorate/GitHub") {
  static readonly layer = Layer.effect(GitHub, make);
}
