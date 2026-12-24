import { Effect, Match, Schema } from "effect";

import { isSecret } from "#exclusions.ts";
import { GitCommands, GitHistory } from "#platform/platform.ts";
import { isWithheld, Withheld } from "#seal/content.ts";
import { clip, fitting } from "#seal/page-budget.ts";
import type { Seal } from "#seal/record.ts";

export class InvalidRead extends Schema.TaggedError<
  InvalidRead,
  { readonly brand: unique symbol }
>()("InvalidRead", { message: Schema.String }) {}

const isGitBlob = Schema.is(Schema.Literal("blob"));

const REV = /^(?!-)[0-9A-Za-z._/~^@{}-]+$/u;

const asInvalidHistoryRead = <A, R>(
  self: Effect.Effect<
    A,
    Effect.Error<ReturnType<GitCommands["Service"]["run"]>>,
    R
  >
) =>
  self.pipe(
    Effect.catchTag("GitFailed", (e) =>
      Effect.fail(new InvalidRead({ message: e.message }))
    )
  );

const historyShow = Effect.fnUntraced(function* historyShow(
  repo: string,
  rev: string,
  inputRev: string | undefined,
  path: string | undefined
) {
  if (!(inputRev !== undefined && inputRev !== "")) {
    return yield* new InvalidRead({ message: "show needs rev" });
  }

  const git = yield* GitCommands;

  if (path !== undefined && path !== "") {
    const isFile = (commit: string) =>
      git
        .run(repo, ["cat-file", "-t", `${commit}:${path}`], [0, 128])
        .pipe(Effect.map((type) => isGitBlob(type.trim())));

    if (!(yield* isFile(rev)) && !(yield* isFile(`${rev}^`))) {
      return yield* new InvalidRead({
        message: `${path} is not a file at ${inputRev} or its parent; pass a file path.`,
      });
    }
  }

  const patchArgs = path !== undefined && path !== "" ? ["--patch"] : [];
  const pathArgs = path !== undefined && path !== "" ? [path] : [];

  const out = yield* git
    .run(repo, [
      "show",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--stat",
      "--format=fuller",
      ...patchArgs,
      rev,
      "--",
      ...pathArgs,
    ])
    .pipe(asInvalidHistoryRead);

  if (path !== undefined && path !== "") {
    return out;
  }

  return out
    .split("\n")
    .filter((l) => !isSecret(l.trim().split(/\s+\|/u)[0]?.trim() ?? ""))
    .join("\n");
});

export const HistoryKindSchema = Schema.Literals(["log", "blame", "show"]);

const historyPrintsFileContent = Schema.is(
  HistoryKindSchema.pick(["blame", "show"])
);

const HistoryRequestSchema = Schema.Struct({
  end: Schema.optionalKey(Schema.Finite),
  kind: HistoryKindSchema,
  limit: Schema.optionalKey(Schema.Finite),
  path: Schema.optionalKey(Schema.String),
  rev: Schema.optionalKey(Schema.String),
  start: Schema.optionalKey(Schema.Finite),
});

type HistoryRequest = typeof HistoryRequestSchema.Type;

const historyOutput = (
  git: GitCommands["Service"],
  repo: string,
  rev: string,
  input: HistoryRequest
) => {
  const { path } = input;

  return Match.value(input.kind).pipe(
    Match.when("log", () => {
      const pathArgs = path !== undefined && path !== "" ? [path] : [];

      return git

        .run(repo, [
          "log",
          "--no-color",
          "--no-ext-diff",
          "--date=short",
          "--format=%h %ad %an %s",
          `-n${Math.min(input.limit ?? 30, 200)}`,
          rev,
          "--",
          ...pathArgs,
        ])
        .pipe(asInvalidHistoryRead);
    }),
    Match.when("blame", () => {
      if (!(path !== undefined && path !== "")) {
        return Effect.fail(new InvalidRead({ message: "blame needs path" }));
      }

      const s = input.start ?? 1;
      const e = input.end ?? s + 80;

      return git
        .run(repo, ["blame", "--date=short", `-L${s},${e}`, rev, "--", path])
        .pipe(asInvalidHistoryRead);
    }),
    Match.when("show", () => historyShow(repo, rev, input.rev, path)),
    Match.exhaustive
  );
};

const withheldHistoryLineage = (
  seal: Seal,
  path: string,
  kind: HistoryRequest["kind"]
) => historyPrintsFileContent(kind) && isWithheld(seal, path);

export const history = Effect.fn("Directorate.history")(function* history(
  seal: Seal,
  input: HistoryRequest
) {
  const git = yield* GitCommands;
  const { path } = input;

  if (path !== undefined && path !== "" && isSecret(path)) {
    return yield* new Withheld({
      message: `${path} is a secret-like path; withheld.`,
    });
  }

  if (
    path !== undefined &&
    path !== "" &&
    withheldHistoryLineage(seal, path, input.kind)
  ) {
    return yield* new Withheld({
      message: `${path} was renamed or copied from a secret-like path; withheld.`,
    });
  }

  if (input.rev !== undefined && input.rev !== "" && !REV.test(input.rev)) {
    return yield* new InvalidRead({
      message: `Invalid revision ${input.rev}.`,
    });
  }

  const committedHead = (yield* git.hasCommit(seal.repo, seal.headSha))
    ? seal.headSha
    : undefined;

  const rev =
    input.rev !== undefined && input.rev !== ""
      ? yield* (yield* GitHistory).revParse(seal.repo, input.rev)
      : committedHead;

  if (!(rev !== undefined && rev !== "")) {
    return "(no committed history)";
  }

  const out = yield* historyOutput(git, seal.repo, rev, input);

  const lines = out
    .replace(/\n$/u, "")
    .split("\n")
    .map((l) => clip(l));

  const n = fitting(lines);

  return n < lines.length
    ? `${lines.slice(0, n).join("\n")}\n… truncated; narrow with path, rev, or lines`
    : lines.join("\n") || "(no output)";
});
