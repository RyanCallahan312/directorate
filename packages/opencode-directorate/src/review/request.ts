import { Effect, Option, Result, Schema } from "effect";

import { Liaison } from "#agents/agent.ts";
import { TargetKindSchema } from "#seal/target.ts";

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
]);

const isReviewScope = Schema.is(ReviewScopeSchema);

export const DEFAULT_REVIEW_SCOPE = ReviewScopeSchema.make("branch");

export const REVIEW_SCOPE_TARGET = Schema.Record(
  ReviewScopeSchema,
  TargetKindSchema
).make({
  branch: "auto",
  local: "local",
  repository: "paths",
});

const SCOPE_FLAG = /^\s*--scope(?=\s|=|$)(?:(?:=|\s+)(?<value>\S+))?/u;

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

class ReviewRequest extends Schema.Class<
  ReviewRequest,
  { readonly brand: unique symbol }
>("directorate/ReviewRequest")({
  body: Schema.String,
  scope: Schema.optional(ReviewScopeSchema),
}) {}

const parseRequest = (text: string) => {
  const flag = SCOPE_FLAG.exec(text);

  if (!flag) {
    return Result.succeed(ReviewRequest.make({ body: text }));
  }

  const scope = flag.groups?.["value"];

  return isReviewScope(scope)
    ? Result.succeed(
        ReviewRequest.make({ body: text.slice(flag[0].length).trim(), scope })
      )
    : Result.fail("Use --scope branch, --scope local, or --scope repository.");
};

const carryRequest = (hasBody: boolean) =>
  `Start a Directorate code review${hasBody ? " using the <user_request> above" : ""}. Interpret it as natural language and carry through the requested target, scope, mode, model preferences, time limit, and any focus or constraints. Use configured defaults for details the user didn't specify. Ask only if a missing or conflicting detail prevents you from honoring the request. Do not silently drop a constraint or widen the target.`;

const requestText = (request: ReviewRequest) => {
  const { body, scope } = request;
  const hasBody = body.trim().length > 0;

  return [
    hasBody ? `<user_request>\n${body}\n</user_request>` : "",
    scope || hasBody
      ? carryRequest(hasBody)
      : "Start a Directorate code review. Before dispatching, use the question tool to offer the mode (configured default, iterate, standard, or deep-audit) and panel preference (configured default, single model, or Directorate Seats). If the user cancels, do not start a review.",
    `Dispatch ${Liaison.id} with the user's request and any clarified options. Leave configured defaults unset rather than guessing them. Wait for the Liaison and relay its final Directive verbatim. Do not run the review yourself.`,
    "Reviewing everything in named files or directories uses a whole-file target (kind: paths, with repository-relative paths), including unchanged files. A request for changes only is a diff review, not a whole-file review.",
    scope
      ? `The --scope flag selects ${scope}. Tell the Liaison to pass scope: "${scope}" to directorate_seal, without a target. If the request also names a conflicting target, ask which to use.`
      : "If no target or scope was requested, do not ask what to review: omit both target and scope so directorate_seal uses the configured default.",
  ]
    .filter(Boolean)
    .join("\n\n");
};

export const reviewRequest = (text: string) =>
  Result.match(parseRequest(text), {
    onFailure: (message) => Effect.fail(new InvalidRequest({ message })),
    onSuccess: (request) => Effect.succeed(requestText(request)),
  });
