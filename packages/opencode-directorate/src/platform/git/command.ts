import {
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { isChildExitFailure, runChildCommand } from "#platform/command.ts";
import { decodeUtf8 } from "#platform/utf8.ts";

export class GitFailed extends Schema.TaggedError<
  GitFailed,
  { readonly brand: unique symbol }
>()("GitFailed", { message: Schema.String }) {}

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

const gitEnv = (extra: Record<string, string> = {}) => ({
  GIT_CONFIG_PARAMETERS: "",
  GIT_EXTERNAL_DIFF: "",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_PAGER: "cat",
  ...extra,
});

export const GIT_TIMEOUT = Duration.seconds(120);

const execGit = (
  repo: string,
  args: readonly string[],
  env: Record<string, string> = {}
) =>
  runChildCommand(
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
    { env: gitEnv(env), timeout: GIT_TIMEOUT }
  );

const run = Effect.fn("Git.run")(function* run(
  repo: string,
  args: readonly string[],
  ok: readonly number[] = [0],
  env: Record<string, string> = {}
) {
  const output = yield* execGit(repo, args, env).pipe(
    Effect.catch((error) =>
      isChildExitFailure(error) && ok.includes(error.code)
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

const runWithEnv = (
  repo: string,
  args: readonly string[],
  env: Record<string, string>
) => run(repo, args, [0], env);

const blob = (repo: string, rev: string, path: string) =>
  runChildCommand("git", ["-C", repo, "cat-file", "blob", `${rev}:${path}`], {
    env: gitEnv(),
    timeout: GIT_TIMEOUT,
  }).pipe(
    Effect.result,
    Effect.flatMap(
      Result.match({
        onFailure: (error) =>
          isChildExitFailure(error) && error.code === 128
            ? Effect.undefined
            : Effect.fail(
                new UnreadableFile({
                  path,
                  reason: error.message,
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

const isIgnored = (repo: string, path: string) =>
  runWithEnv(repo, ["check-ignore", "-q", "--", path], {
    GIT_LITERAL_PATHSPECS: "0",
  }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false)
  );

const indexMode = (repo: string, path: string) =>
  run(repo, ["ls-files", "--stage", "-z", "--", path]).pipe(
    Effect.map(
      (out) => /^(?<mode>\d+) [0-9a-f]+ 0\t/u.exec(out)?.groups?.["mode"]
    )
  );

const root = (dir: string) =>
  run(dir, ["rev-parse", "--show-toplevel"]).pipe(
    Effect.map((out) => out.trim())
  );

const rootOption = (dir: string) =>
  runChildCommand("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
    env: gitEnv({ LC_ALL: "C" }),
    timeout: GIT_TIMEOUT,
  }).pipe(
    Effect.map((out) => Option.some(decodeUtf8(out).trim())),
    Effect.catchIf(
      (error) =>
        isChildExitFailure(error) &&
        error.code === 128 &&
        error.message.includes("not a git repository"),
      () => Effect.succeed(Option.none<string>())
    ),
    Effect.mapError(
      (cause) =>
        new GitFailed({ message: `git rev-parse failed: ${cause.message}` })
    )
  );

const make = Effect.gen(function* make() {
  const spawner = yield* ChildProcessSpawner;
  const provide = Effect.provideService(ChildProcessSpawner, spawner);

  return {
    blob: (...args: Parameters<typeof blob>) => blob(...args).pipe(provide),
    execGit: (...args: Parameters<typeof execGit>) =>
      execGit(...args).pipe(provide),
    hasCommit: (...args: Parameters<typeof hasCommit>) =>
      hasCommit(...args).pipe(provide),
    indexMode: (...args: Parameters<typeof indexMode>) =>
      indexMode(...args).pipe(provide),
    isIgnored: (...args: Parameters<typeof isIgnored>) =>
      isIgnored(...args).pipe(provide),
    root: (dir: string) => root(dir).pipe(provide),
    rootOption: (dir: string) => rootOption(dir).pipe(provide),
    run: (...args: Parameters<typeof run>) => run(...args).pipe(provide),
    runWithEnv: (...args: Parameters<typeof runWithEnv>) =>
      runWithEnv(...args).pipe(provide),
  };
});

export class GitCommands extends Context.Service<
  GitCommands,
  Effect.Success<typeof make>
>()("directorate/GitCommands") {
  static readonly layer = Layer.effect(GitCommands, make);
}
