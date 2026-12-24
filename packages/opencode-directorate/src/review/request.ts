import { Effect, Option, Result, Schema } from "effect";

import { Liaison } from "#agents/agent.ts";
import { RepoPath, RepoScope } from "#seal/repo-path.ts";
import { TargetKindSchema, Target, isWorktreeImage } from "#seal/target.ts";

/** Review modes by decision risk: a fast inner loop, the standard pre-merge review, and a full audit. */
export const ModeSchema = Schema.Literals([
  "iterate",
  "standard",
  "deep-audit",
]);

export type Mode = typeof ModeSchema.Type;

export const isIterate = Schema.is(ModeSchema.pick(["iterate"]));

export const DEFAULT_MODE = ModeSchema.make("standard");

export const DEFAULT_BUDGET = Schema.Record(ModeSchema, Schema.Finite).make({
  "deep-audit": 60,
  iterate: 10,
  standard: 20,
});

/** Modes written before the V2 cutover. Only the storage and settings migrators read them. */
export const LegacyModeSchema = Schema.Literals([
  "default",
  "code-quality",
  "full",
]);

export const isLegacyMode = Schema.is(LegacyModeSchema);

const MIGRATED_MODE = Schema.Record(LegacyModeSchema, ModeSchema).make({
  "code-quality": "standard",
  default: "standard",
  full: "deep-audit",
});

/** The V2 mode a stored legacy mode migrates to; None for anything else. */
export const migratedMode = (stored: Schema.Json | undefined) =>
  Option.map(
    Schema.decodeUnknownOption(LegacyModeSchema)(stored),
    (legacy) => MIGRATED_MODE[legacy]
  );

export const PANEL_BUDGET_FACTOR = 1.5;

const RECHECK_MIN_MINUTES = 10;

export const recheckMinutes = (mode: Mode) =>
  Math.max(RECHECK_MIN_MINUTES, Math.round(DEFAULT_BUDGET[mode] / 2));

export const ReviewScopeSchema = Schema.Literals([
  "branch",
  "local",
  "repository",
  "staged",
  "unstaged",
  "committed",
]);

export const isReviewScope = Schema.is(ReviewScopeSchema);

const ScopeNameSchema = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_-]{0,63}$/u)
);

export const ScopeSelectorSchema = Schema.Union([
  ReviewScopeSchema,
  ScopeNameSchema,
]);

export const isScopeName = Schema.is(ScopeNameSchema);
export const DEFAULT_REVIEW_SCOPE = ReviewScopeSchema.make("branch");

export const REVIEW_SCOPE_TARGET = Schema.Record(
  ReviewScopeSchema,
  Schema.Struct({
    kind: TargetKindSchema,
    base: Schema.optionalKey(Schema.String),
  })
).make({
  branch: { kind: "auto" },
  local: { kind: "local" },
  repository: { kind: "paths" },
  staged: { kind: "staged" },
  unstaged: { kind: "unstaged" },
  committed: { kind: "range", base: "@default" },
});

export const supportsUntracked = (scope: typeof ReviewScopeSchema.Type) =>
  isWorktreeImage(Target.make(REVIEW_SCOPE_TARGET[scope]).postImage);

const SCOPE_FLAG = /^\s*--scope(?=\s|=|$)(?:(?:=|\s+)(?<value>\S+))?/u;

const SELECT_FLAG =
  /^\s*--(?<key>path|exclude)(?:=|\s+)(?:"(?<double>[^"]+)"|'(?<single>[^']+)'|(?<bare>[^"'\s]\S*))(?=\s|$)/u;

const decodePath = Schema.decodeUnknownOption(RepoScope);
const decodeExclude = Schema.decodeUnknownOption(RepoPath);

export const hasSelectionFlag = (text: string) =>
  /^\s*--(?:scope|path|exclude|include-untracked|since-last-review|recheck)(?=\s|=|$)/u.test(
    text
  );

const INCLUDE_NEW = /^\s*--include-untracked(?=\s|$)/u;
const SINCE_LAST = /^\s*--since-last-review(?=\s|$)/u;
const isPathFlag = Schema.is(Schema.Literal("path"));

const RECHECK_FLAG =
  /^\s*--recheck(?=\s|=|$)(?:(?:=|\s+)(?<seal>directorate-\S+))?/u;

export const recheckFlag = (text: string) => {
  const flag = RECHECK_FLAG.exec(text);

  return flag
    ? {
        rest: text.slice(flag[0].length).trim(),
        seal: flag.groups?.["seal"],
      }
    : undefined;
};

export class InvalidRequest extends Schema.TaggedError<
  InvalidRequest,
  { readonly brand: unique symbol }
>()("InvalidRequest", { message: Schema.String }) {}

const encodeFilterPaths = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.String))
);

class ReviewRequest extends Schema.Class<
  ReviewRequest,
  { readonly brand: unique symbol }
>("directorate/ReviewRequest")({
  body: Schema.String,
  scope: Schema.optional(ScopeSelectorSchema),
  paths: Schema.Array(Schema.String),
  exclude: Schema.Array(Schema.String),
  untracked: Schema.Boolean,
  since: Schema.Boolean,
}) {
  get filters() {
    return [
      this.paths.length ? `paths: ${encodeFilterPaths(this.paths)}` : undefined,
      this.exclude.length
        ? `exclude: ${encodeFilterPaths(this.exclude)}`
        : undefined,
      this.untracked ? "includeUntracked: true" : undefined,
    ]
      .filter(Boolean)
      .join(", ");
  }
}

const pathArg = ({ groups }: RegExpExecArray) =>
  groups?.["double"] ?? groups?.["single"] ?? groups?.["bare"];

const leadingFlags = (body: string) => {
  const preset = SCOPE_FLAG.exec(body);
  const previous = SINCE_LAST.exec(body);
  const include = INCLUDE_NEW.exec(body);
  const selection = SELECT_FLAG.exec(body);

  return {
    preset,
    previous,
    include,
    selection,
    flag: preset ?? previous ?? include ?? selection,
  };
};

const validPath = (value: string | undefined, path: boolean): value is string =>
  value !== undefined &&
  value.trim() !== "" &&
  !value?.startsWith("--") &&
  Option.isSome(path ? decodePath(value) : decodeExclude(value));

const parseRequest = (text: string) => {
  const paths: string[] = [];
  const exclude: string[] = [];
  let body = text;
  let since = false;
  let untracked = false;
  let scope: string | undefined;

  while (body.trimStart().startsWith("--")) {
    const { preset, previous, include, selection, flag } = leadingFlags(body);

    if (!flag) {
      if (hasSelectionFlag(body)) {
        return Result.fail(
          "Use --path <file or directory>, --exclude <path>, --include-untracked or --since-last-review."
        );
      }

      break;
    }

    if ((preset || previous) && (scope !== undefined || since)) {
      return Result.fail("Choose one --scope or --since-last-review.");
    }

    if (preset) {
      const value = preset.groups?.["value"];

      if (!isScopeName(value)) {
        return Result.fail(scopeHelp);
      }

      scope = value;
    }

    if (previous) {
      since = true;
    }

    if (include) {
      untracked = true;
    }

    if (selection) {
      const value = pathArg(selection);

      const path = isPathFlag(selection.groups?.["key"]);

      if (!validPath(value, path)) {
        return Result.fail(
          "Supply a literal repository path for --path or --exclude."
        );
      }

      const list = path ? paths : exclude;
      list.push(value);
    }

    body = body.slice(flag[0].length).trim();
  }

  if (untracked && isReviewScope(scope) && !supportsUntracked(scope)) {
    return Result.fail(
      "--include-untracked requires a working-tree destination."
    );
  }

  return Result.succeed(
    ReviewRequest.make({ body, scope, paths, exclude, untracked, since })
  );
};

const scopeHelp = `Use ${ReviewScopeSchema.literals.map((s) => `--scope ${s}`).join(", ")}, or a configured scope name.`;

const carryRequest = (hasBody: boolean) =>
  `Start a Directorate code review${hasBody ? " using the <user_request> above" : ""}. Interpret it as natural language and carry through the requested target, scope, mode, model preferences, time limit, and any focus or constraints. Use configured defaults for details the user didn't specify. Ask only if a missing or conflicting detail prevents you from honoring the request. Do not silently drop a constraint or widen the target.`;

const targetInstructions = (request: ReviewRequest) => {
  const { scope, filters } = request;

  if (request.since) {
    return `Tell the Liaison to pass target: { kind: "since" }${filters ? ` and ${filters}` : ""} to directorate_seal, without a scope or recheck.`;
  }

  if (scope !== undefined && scope !== "") {
    return `The --scope flag selects ${scope}. Tell the Liaison to pass scope: "${scope}"${filters ? ` and ${filters}` : ""} to directorate_seal, without a target. If the request also names a conflicting target, ask which to use.`;
  }

  const instructions =
    "If no target or scope was requested, do not ask what to review: omit both target and scope so directorate_seal uses the configured default.";

  return filters
    ? `${instructions} Pass these additional restrictions to directorate_seal: ${filters}.`
    : instructions;
};

const requestText = (request: ReviewRequest) => {
  const { body, scope } = request;
  const hasBody = body.trim().length > 0;

  return [
    hasBody ? `<user_request>\n${body}\n</user_request>` : "",
    (scope !== undefined && scope !== "") ||
    hasBody ||
    request.since ||
    request.filters
      ? carryRequest(hasBody)
      : "Start a Directorate code review. Before dispatching, use the question tool to offer the mode (configured default, iterate, standard, or deep-audit) and panel preference (configured default, single model, or Directorate Seats). If the user cancels, do not start a review.",
    `Dispatch ${Liaison.id} with the user's request and any clarified options. Leave configured defaults unset rather than guessing them. Wait for the Liaison and relay its final Directive verbatim. Do not run the review yourself.`,
    "Reviewing everything in named files or directories uses a whole-file target (kind: paths, with repository-relative paths), including unchanged files. A request for changes only is a diff review, not a whole-file review.",
    targetInstructions(request),
  ]
    .filter(Boolean)
    .join("\n\n");
};

export const reviewRequest = Effect.fnUntraced(function* requestPrompt(
  text: string,
  names: Effect.Effect<readonly string[], InvalidRequest> = Effect.succeed([])
) {
  const request = yield* Effect.fromResult(parseRequest(text)).pipe(
    Effect.mapError((message) => new InvalidRequest({ message }))
  );

  const { scope } = request;

  if (
    scope !== undefined &&
    scope !== "" &&
    !isReviewScope(scope) &&
    !(yield* names).includes(scope)
  ) {
    return yield* new InvalidRequest({ message: scopeHelp });
  }

  return requestText(request);
});
