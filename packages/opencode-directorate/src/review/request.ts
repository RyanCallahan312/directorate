import { Effect, Option, Result, Schema } from "effect";

import { Liaison } from "#agents/agent.ts";
import { RepoPath, RepoScope } from "#seal/repo-path.ts";
import { SealIdSchema } from "#seal/seal-id.ts";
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

const reservedProfile = Schema.is(Schema.Literals(["constructor", "unset"]));

export const ProfileNameSchema = ScopeNameSchema.check(
  Schema.makeFilter(
    (name) => !reservedProfile(name) || "Reserved profile name."
  )
);

export const isProfileName = Schema.is(ProfileNameSchema);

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

const PROFILE_FLAG = /^\s*--profile(?=\s|=|$)(?:(?:=|\s+)(?<value>\S+))?/u;
const SCOPE_FLAG = /^\s*--scope(?=\s|=|$)(?:(?:=|\s+)(?<value>\S+))?/u;

const SELECT_FLAG =
  /^\s*--(?<key>path|exclude)(?:=|\s+)(?:"(?<double>[^"]+)"|'(?<single>[^']+)'|(?<bare>[^"'\s]\S*))(?=\s|$)/u;

const decodePath = Schema.decodeUnknownOption(RepoScope);
const decodeExclude = Schema.decodeUnknownOption(RepoPath);

export const hasSelectionFlag = (text: string) =>
  /^\s*--(?:profile|scope|path|exclude|include-untracked|since-last-review|plan|recheck)(?=\s|=|$)/u.test(
    text
  );

const PLAN = /^\s*--plan(?=\s|$)/u;
const INCLUDE_NEW = /^\s*--include-untracked(?=\s|$)/u;
const SINCE_LAST = /^\s*--since-last-review(?=\s|$)/u;
const isPathFlag = Schema.is(Schema.Literal("path"));

const RECHECK_FLAG =
  /^\s*--recheck(?=\s|=|$)(?:(?:=|\s+)(?<seal>directorate-\S+))?/u;

export const recheckFlag = (text: string) => {
  const start = PLAN.exec(text);
  const body = start ? text.slice(start[0].length) : text;
  const flag = RECHECK_FLAG.exec(body);

  const rest = body.slice(flag?.[0].length ?? 0).trim();
  const after = start ? null : PLAN.exec(rest);
  const plan = start || after ? { plan: true } : {};

  return flag
    ? {
        ...plan,
        rest: after ? rest.slice(after[0].length).trim() : rest,
        seal: flag.groups?.["seal"],
      }
    : undefined;
};

export class InvalidRequest extends Schema.TaggedError<
  InvalidRequest,
  { readonly brand: unique symbol }
>()("InvalidRequest", { message: Schema.String }) {}

const CommandOptionsSchema = Schema.Struct({
  scope: Schema.optional(ScopeSelectorSchema),
  profile: Schema.optional(ProfileNameSchema),
  paths: Schema.optional(Schema.Array(RepoScope)),
  exclude: Schema.optional(Schema.Array(RepoPath)),
  includeUntracked: Schema.optional(Schema.Boolean),
  target: Schema.optional(Schema.Struct({ kind: Schema.Literal("since") })),
  recheck: Schema.optional(SealIdSchema),
  plan: Schema.optional(Schema.Boolean),
});

const encodeOptions = Schema.encodeSync(
  Schema.fromJsonString(CommandOptionsSchema)
);

export const commandOptions = (options: typeof CommandOptionsSchema.Type) =>
  `Forward these exact directorate_seal arguments to the Liaison. Preserve every field when adding the user's other options.\ndirectorate_seal: ${encodeOptions(options)}`;

class ReviewRequest extends Schema.Class<
  ReviewRequest,
  { readonly brand: unique symbol }
>("directorate/ReviewRequest")({
  body: Schema.String,
  plan: Schema.Boolean,
  profile: Schema.optional(ProfileNameSchema),
  scope: Schema.optional(ScopeSelectorSchema),
  paths: Schema.Array(Schema.String),
  exclude: Schema.Array(Schema.String),
  untracked: Schema.Boolean,
  since: Schema.Boolean,
}) {
  get options() {
    return {
      scope: this.scope,
      profile: this.profile,
      paths: this.paths.length ? this.paths : undefined,
      exclude: this.exclude.length ? this.exclude : undefined,
      includeUntracked: this.untracked ? true : undefined,
      target: this.since ? { kind: "since" as const } : undefined,
      plan: this.plan ? true : undefined,
    };
  }
}

const pathArg = ({ groups }: RegExpExecArray) =>
  groups?.["double"] ?? groups?.["single"] ?? groups?.["bare"];

const leadingFlags = (body: string) => {
  const plan = PLAN.exec(body);
  const choice = PROFILE_FLAG.exec(body);
  const preset = SCOPE_FLAG.exec(body);
  const previous = SINCE_LAST.exec(body);
  const include = INCLUDE_NEW.exec(body);
  const selection = SELECT_FLAG.exec(body);

  return {
    preset,
    previous,
    include,
    selection,
    choice,
    plan,
    flag: plan ?? choice ?? preset ?? previous ?? include ?? selection,
  };
};

const validPath = (value: string | undefined, path: boolean): value is string =>
  value !== undefined &&
  value.trim() !== "" &&
  !value?.startsWith("--") &&
  Option.isSome(path ? decodePath(value) : decodeExclude(value));

const uniqueProfile = (flag: RegExpExecArray, prior?: string) => {
  const value = flag.groups?.["value"];

  return prior === undefined && isProfileName(value) ? value : undefined;
};

const conflictingScope = (
  flags: ReturnType<typeof leadingFlags>,
  scope: string | undefined,
  since: boolean
) =>
  (flags.preset ?? flags.previous) !== null && (scope !== undefined || since);

const incompatibleSelection = (untracked: boolean, scope?: string) =>
  untracked && isReviewScope(scope) && !supportsUntracked(scope);

const parseRequest = (text: string) => {
  const paths: string[] = [];
  const exclude: string[] = [];
  let body = text;
  let plan = false;
  let since = false;
  let untracked = false;
  let profile: string | undefined;
  let scope: string | undefined;

  while (body.trimStart().startsWith("--")) {
    const flags = leadingFlags(body);
    const { choice, preset, previous, include, selection, flag } = flags;

    if (!flag) {
      if (hasSelectionFlag(body)) {
        return Result.fail(
          "Use --plan, --path <file or directory>, --exclude <path>, --include-untracked or --since-last-review. Use --recheck separately with an optional --plan."
        );
      }

      break;
    }

    if (conflictingScope(flags, scope, since)) {
      return Result.fail("Choose one --scope or --since-last-review.");
    }

    if (choice) {
      profile = uniqueProfile(choice, profile);

      if (profile === undefined) {
        return Result.fail("Supply one --profile <name>.");
      }
    }

    if (preset) {
      const value = preset.groups?.["value"];

      if (!isScopeName(value)) {
        return Result.fail(scopeHelp);
      }

      scope = value;
    }

    if (flags.plan) {
      if (plan) {
        return Result.fail("Pass --plan only once.");
      }

      plan = true;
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

  if (incompatibleSelection(untracked, scope)) {
    return Result.fail(
      "--include-untracked requires a working-tree destination."
    );
  }

  return Result.succeed(
    ReviewRequest.make({
      body,
      plan,
      profile,
      scope,
      paths,
      exclude,
      untracked,
      since,
    })
  );
};

const scopeHelp = `Use ${ReviewScopeSchema.literals.map((s) => `--scope ${s}`).join(", ")}, or a configured scope name.`;

const carryRequest = (hasBody: boolean) =>
  `Start a Directorate code review${hasBody ? " using the <user_request> above" : ""}. Interpret it as natural language and carry through the requested target, scope, profile, model preferences, time limit, and any focus or constraints. Let the Liaison choose a profile from its descriptions unless the user selected one. Use configured defaults for other unspecified details. Ask only if a missing or conflicting detail prevents you from honoring the request. Do not silently drop a constraint or widen the target.`;

const targetInstructions = (request: ReviewRequest) => {
  if (request.since) {
    return "Use the previous seal as the baseline for a fresh review. Omit scope and recheck.";
  }

  if (request.scope !== undefined) {
    return "Use the selected scope without a target. If the request also names a conflicting target, ask which to use.";
  }

  return "If no target or scope was requested, do not ask what to review: omit both target and scope so directorate_seal uses the configured default.";
};

export const planInstructions =
  "Show the proposed scope and partitions to the requester, wait for confirmation and send their answer to the same Liaison session.";

const requestText = (request: ReviewRequest, names: readonly string[]) => {
  const { body, options } = request;
  const hasBody = body.trim().length > 0;
  const selected = Object.values(options).some((value) => value !== undefined);

  return [
    hasBody ? `<user_request>\n${body}\n</user_request>` : "",
    hasBody || selected
      ? carryRequest(hasBody)
      : `Start a Directorate code review. Before dispatching, use the question tool to offer the profile (automatic selection, configured default, ${names.join(", ")}) and panel preference (configured default, single model, or Directorate Seats). If the user cancels, do not start a review.`,
    selected && commandOptions(options),
    `Dispatch ${Liaison.id} with the user's request and any clarified options. Forward any explicit choice, including a request for the configured default. Otherwise leave the profile to the Liaison. Wait for the Liaison and relay its final Directive verbatim. Do not run the review yourself.`,
    "Reviewing everything in named files or directories uses a whole-file target (kind: paths, with repository-relative paths), including unchanged files. A request for changes only is a diff review, not a whole-file review.",
    targetInstructions(request),
    request.plan && planInstructions,
  ]
    .filter(Boolean)
    .join("\n\n");
};

const ReviewChoicesSchema = Schema.Struct({
  profiles: Schema.Array(ProfileNameSchema),
  scopes: Schema.Array(ScopeSelectorSchema),
});

export const reviewRequest = Effect.fnUntraced(function* requestPrompt(
  text: string,
  choices: (
    name?: string
  ) => Effect.Effect<typeof ReviewChoicesSchema.Type, InvalidRequest> = () =>
    Effect.succeed({ profiles: ModeSchema.literals, scopes: [] })
) {
  const request = yield* Effect.fromResult(parseRequest(text)).pipe(
    Effect.mapError((message) => new InvalidRequest({ message }))
  );

  const { scope, profile } = request;
  const { profiles, scopes } = yield* choices(profile);

  if (profile !== undefined && !profiles.includes(profile)) {
    return yield* new InvalidRequest({
      message: `Unknown review profile "${profile}". Choose from ${profiles.join(", ")}.`,
    });
  }

  if (
    scope !== undefined &&
    scope !== "" &&
    !isReviewScope(scope) &&
    !scopes.includes(scope)
  ) {
    return yield* new InvalidRequest({ message: scopeHelp });
  }

  return requestText(request, profiles);
});
