import { Struct, DateTime, Duration, Effect, Option, Schema } from "effect";

import { GitCommands } from "#platform/platform.ts";
import {
  amendBrief,
  IntentBrief,
  IntentClaim,
  IntentConflict,
  IntentGate,
  ReviewProposal,
  StatedIntentSchema,
  statedBrief,
  withFocus,
} from "#review/brief.ts";
import { Window } from "#review/window.ts";
import type { Seal } from "#seal/record.ts";
import { pathArea } from "#seal/repo-path.ts";
import type { Target } from "#seal/target.ts";

/** Stage 0 reads history under this deadline; past it, the gate decides from the sealed files alone. */
export const STAGE0_TIMEOUT = Duration.seconds(5);

const COMMIT_LIMIT = 200;
const SHOWN_SUBJECTS = 3;
const INFERRED_SCOPE_LIMIT = 5;
const MAJOR_SUBSYSTEM_LINES = 100;
const MAJOR_SUBSYSTEM_SHARE = 0.3;
const LARGE_DIFF_LINES = 2000;
const LARGE_DIFF_FILES = 60;

const CommitSchema = Schema.Struct({
  sha: Schema.String,
  subject: Schema.String,
});

const ReadCommits = { commits: Schema.Array(CommitSchema) };

/**
 * The sealed range's commits as Stage 0 read them: all of them, only the newest `COMMIT_LIMIT` of a longer range, or
 * none when Git failed or missed the deadline. Only a complete history can show that a commit is not in the range.
 */
export const HistorySchema = Schema.TaggedUnion({
  Complete: ReadCommits,
  Partial: ReadCommits,
  Unavailable: {},
});

export type History = typeof HistorySchema.Type;

const isComplete = HistorySchema.isAnyOf(["Complete"]);

const SubsystemSchema = Schema.Struct({
  lines: Schema.Finite,
  path: Schema.String,
});

/** What Stage 0 gathered, read-only, before formalizing the brief. */
export class Stage0Context extends Schema.Class<
  Stage0Context,
  { readonly brand: unique symbol }
>("directorate/Stage0Context")({
  baseSha: Schema.String,
  changedFiles: Schema.Finite,
  changedLines: Schema.Finite,
  headSha: Schema.String,
  history: HistorySchema,
  paths: Schema.Array(Schema.String),
  pullRequest: Schema.optional(Schema.String),
  subsystems: Schema.Array(SubsystemSchema),
}) {}

export const Stage0RequestSchema = Schema.Struct({
  carried: Schema.optional(IntentBrief),
  explicitBar: Schema.Boolean,
  plan: Schema.optional(Schema.Boolean),
  focus: Schema.optional(Schema.String),
  stated: Schema.optional(StatedIntentSchema),
});

export type Stage0Request = typeof Stage0RequestSchema.Type;

const SHA = /\b[0-9a-f]{7,40}\b/giu;
const HAS_DIGIT = /\d/u;
const HAS_HEX_LETTER = /[a-f]/iu;

const REFERENCE =
  /(?<![\w/.-])(?<path>(?:[\w.-]+\/)*[\w.-]+\.(?:md|mdx|markdown|rst|adoc|txt))(?![\w/-])/gu;

const shaTokens = (text: string) =>
  [...text.matchAll(SHA)].flatMap((m) => {
    const token = m[0].toLowerCase();

    return HAS_DIGIT.test(token) && HAS_HEX_LETTER.test(token) ? [token] : [];
  });

/** Plan and spec documents the request names, as written. */
export const referencedPaths = (text: string) => [
  ...new Set(
    [...text.matchAll(REFERENCE)].flatMap((m) => m.groups?.["path"] ?? [])
  ),
];

const lastSegment = (path: string) => path.split("/").at(-1) ?? path;

const normalizedPath = (text: string) =>
  text.trim().replace(/^\.\//u, "").replace(/\/+$/u, "");

const looksLikePath = (text: string) =>
  !/\s/u.test(text.trim()) && /\/|\.\w+$/u.test(text.trim());

const parseLog = (out: string) =>
  out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha = "", ...subject] = line.split("\t");

      return CommitSchema.make({ sha, subject: subject.join("\t") });
    });

const subsystemsOf = (seal: Seal) =>
  [
    ...Map.groupBy(
      seal.files.filter((f) => f.isChanged),
      (f) => pathArea(f.path)
    ),
  ]
    .map(([path, files]) =>
      SubsystemSchema.make({
        lines: files.reduce((n, f) => n + f.added + f.removed, 0),
        path,
      })
    )
    .toSorted((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));

const statedTexts = (request: Stage0Request) => {
  const inScopeClaims = request.stated?.in_scope ?? [];

  return [
    request.stated?.request,
    request.stated?.goal,
    request.stated?.expected_target,
    request.focus,
    ...inScopeClaims,
  ].filter((t) => t !== undefined);
};

/** One commit past the limit tells a range of exactly `COMMIT_LIMIT` commits from a longer one. */
const historyOf = (read: readonly (typeof CommitSchema.Type)[]) =>
  read.length > COMMIT_LIMIT
    ? HistorySchema.cases.Partial.make({ commits: read.slice(0, COMMIT_LIMIT) })
    : HistorySchema.cases.Complete.make({ commits: read });

const sealedHistory = Effect.fnUntraced(function* sealedHistory(seal: Seal) {
  if (seal.baseSha === seal.headSha) {
    return HistorySchema.cases.Complete.make({ commits: [] });
  }

  const git = yield* GitCommands;

  return yield* git
    .run(seal.repo, [
      "log",
      `--max-count=${COMMIT_LIMIT + 1}`,
      "--format=%H%x09%s",
      `${seal.baseSha}..${seal.headSha}`,
    ])
    .pipe(
      Effect.map((out) => historyOf(parseLog(out))),
      Effect.timeoutOption(STAGE0_TIMEOUT),
      Effect.orElseSucceed(() => Option.none<History>()),
      Effect.map(
        Option.getOrElse(() => HistorySchema.cases.Unavailable.make({}))
      )
    );
});

/** Bounded, read-only gather: the sealed range's commits, the PR the target names, and the change's shape. */
const gatherStage0 = Effect.fnUntraced(function* gatherStage0(seal: Seal) {
  const changed = seal.files.filter((f) => f.isChanged);

  return Stage0Context.make({
    baseSha: seal.baseSha,
    changedFiles: changed.length,
    changedLines: changed.reduce((n, f) => n + f.added + f.removed, 0),
    headSha: seal.headSha,
    history: yield* sealedHistory(seal),
    paths: seal.files.map((f) => f.path),
    pullRequest: seal.target.isPullRequest ? seal.description : undefined,
    subsystems: subsystemsOf(seal),
  });
});

const inferredGoal = (ctx: Stage0Context): IntentClaim | undefined => {
  if (ctx.pullRequest !== undefined && ctx.pullRequest !== "") {
    return IntentClaim.inferred(ctx.pullRequest);
  }

  const read = HistorySchema.match(ctx.history, {
    Complete: (h) => h.commits,
    Partial: (h) => h.commits,
    Unavailable: () => [],
  });

  const subjects = read.flatMap((c) =>
    c.subject.trim() ? [c.subject.trim()] : []
  );

  if (!subjects.length) {
    return undefined;
  }

  const shown = subjects.slice(0, SHOWN_SUBJECTS).join("; ");
  const more = subjects.length - SHOWN_SUBJECTS;

  if (!isComplete(ctx.history)) {
    return IntentClaim.inferred(
      `${shown} (from the ${COMMIT_LIMIT} newest of more than ${COMMIT_LIMIT} commits)`
    );
  }

  return IntentClaim.inferred(
    more > 0 ? `${shown} (and ${more} more commits)` : shown
  );
};

const excludes = (exclusions: readonly IntentClaim[], path: string) =>
  exclusions.some((c) => {
    const excluded = normalizedPath(c.text).toLowerCase();
    const p = path.toLowerCase();

    return (
      p === excluded ||
      p.startsWith(`${excluded}/`) ||
      excluded.includes(lastSegment(p))
    );
  });

const inferredScope = (
  exclusions: readonly IntentClaim[],
  ctx: Stage0Context
) =>
  ctx.subsystems
    .filter((s) => !excludes(exclusions, s.path))
    .slice(0, INFERRED_SCOPE_LIMIT)
    .map((s) => IntentClaim.inferred(s.path));

const recorded = ({ carried, focus, stated }: Stage0Request) => {
  if (carried) {
    return withFocus(stated ? amendBrief(carried, stated) : carried, focus);
  }

  return withFocus(statedBrief(stated), focus);
};

/** Formalize the brief: user-stated claims first; inferred ones only fill gaps and never cross a user-stated exclusion. */
export const formalize = (
  request: Stage0Request,
  ctx: Stage0Context
): IntentBrief | undefined => {
  const stated = recorded(request);

  const goal =
    stated?.goal.userStated === true
      ? stated.goal
      : (inferredGoal(ctx) ?? stated?.goal);

  if (!goal) {
    return undefined;
  }

  const brief =
    stated ??
    IntentBrief.make({
      explicitExclusions: [],
      goal,
      inScope: [],
      unverifiableExternal: [],
    });

  const briefReferences = brief.references ?? [];

  const references = [
    ...new Set([
      ...briefReferences,
      ...referencedPaths(statedTexts(request).join("\n")),
    ]),
  ];

  const referencesFields = references.length ? { references } : {};

  return IntentBrief.make(
    Struct.assign(brief, {
      goal,
      inScope: brief.inScope.length
        ? brief.inScope
        : inferredScope(brief.explicitExclusions, ctx),
      ...referencesFields,
    })
  );
};

const shaConflicts = (
  brief: IntentBrief | undefined,
  ctx: Stage0Context,
  said: string | undefined
) => {
  if (!isComplete(ctx.history)) {
    return [];
  }

  const { commits } = ctx.history;

  const known = [ctx.headSha, ctx.baseSha, ...commits.map((c) => c.sha)].map(
    (s) => s.toLowerCase()
  );

  const named = [
    said,
    brief?.goal.userStated === true ? brief.goal.text : undefined,
    brief?.expectedTarget?.text,
    ...(brief?.inScope ?? []).flatMap((c) => (c.userStated ? [c.text] : [])),
  ].flatMap((t) => (t !== undefined && t !== "" ? shaTokens(t) : []));

  return [...new Set(named)].flatMap((sha) =>
    known.some((k) => k.startsWith(sha))
      ? []
      : [
          IntentConflict.make({
            detail: `The request names commit ${sha}, which is neither the sealed head (${ctx.headSha.slice(0, 12)}) nor among the ${commits.length} commits in the sealed range.`,
            kind: "sha-mismatch",
          }),
        ]
  );
};

const untouchedScope = (brief: IntentBrief, ctx: Stage0Context) =>
  brief.inScope.flatMap((c) => {
    const p = normalizedPath(c.text);

    const touched = ctx.paths.some(
      (path) => path === p || path.startsWith(`${p}/`)
    );

    return c.userStated && looksLikePath(c.text) && !touched
      ? [
          IntentConflict.make({
            detail: `The requested scope names ${p}, which the sealed change does not touch.`,
            kind: "untouched-scope",
          }),
        ]
      : [];
  });

const unmentionedSubsystems = (
  brief: IntentBrief,
  ctx: Stage0Context,
  said: string | undefined
) => {
  const statedTarget =
    brief.expectedTarget?.userStated === true ? [brief.expectedTarget] : [];

  const scope = [...brief.inScope.filter((c) => c.userStated), ...statedTarget];

  if (!scope.length) {
    return [];
  }

  const mentioned = [
    ...[...scope, ...brief.explicitExclusions, brief.goal].map((c) => c.text),
    said ?? "",
  ]
    .join("\n")
    .toLowerCase();

  const floor = Math.max(
    MAJOR_SUBSYSTEM_LINES,
    ctx.changedLines * MAJOR_SUBSYSTEM_SHARE
  );

  return ctx.subsystems.flatMap((s) =>
    s.lines >= floor && !mentioned.includes(lastSegment(s.path).toLowerCase())
      ? [
          IntentConflict.make({
            detail: `${s.lines} of ${ctx.changedLines} changed lines are in ${s.path}, which the stated scope never mentions.`,
            kind: "unmentioned-subsystem",
          }),
        ]
      : []
  );
};

const missingBar = (
  brief: IntentBrief | undefined,
  ctx: Stage0Context,
  explicitBar: boolean
) =>
  !explicitBar &&
  !(brief?.riskAppetite?.userStated === true) &&
  (ctx.changedLines >= LARGE_DIFF_LINES || ctx.changedFiles >= LARGE_DIFF_FILES)
    ? [
        IntentConflict.make({
          detail: `The change is large (${ctx.changedFiles} files, ${ctx.changedLines} changed lines) and the request sets no bar: no mode and no risk appetite.`,
          kind: "missing-bar",
        }),
      ]
    : [];

/**
 * The Adaptive Confidence Gate: nothing when target, goal, and diff align; the concrete conflicts otherwise.
 * Only what this request states is checked: claims carried from an earlier review were settled there.
 */
export const adaptiveGate = (
  brief: IntentBrief | undefined,
  ctx: Stage0Context,
  request: Stage0Request
) => {
  const said = request.stated?.request;

  const checked = request.carried
    ? withFocus(statedBrief(request.stated), request.focus)
    : brief;

  const checkedItems = checked
    ? [
        ...untouchedScope(checked, ctx),
        ...unmentionedSubsystems(checked, ctx, said),
      ]
    : [];

  const requested =
    request.plan === true
      ? [
          IntentConflict.make({
            kind: "scope-confirmation",
            detail:
              "Confirm the target, filters, profile and time budget, or select a different scope.",
          }),
        ]
      : [];

  const [first, ...rest] = [
    ...shaConflicts(checked, ctx, said),
    ...checkedItems,
    ...missingBar(brief, ctx, request.explicitBar),
    ...requested,
  ];

  return first ? IntentGate.make({ conflicts: [first, ...rest] }) : undefined;
};

const requestedRef = (seal: Seal, requested?: typeof Target.Encoded) => {
  if (requested && seal.target.isCommit) {
    return requested.commit ?? requested.head ?? "HEAD";
  }

  return requested?.base === "@default" ? requested.base : undefined;
};

/** Stage 0: gather, formalize, and gate, returning the seal with its frozen brief before its first commit. */
export const intentStage = Effect.fnUntraced(function* intentStage(
  seal: Seal,
  request: Stage0Request,
  requested?: typeof Target.Encoded
) {
  const ctx = yield* gatherStage0(seal);
  const brief = formalize(request, ctx);

  const gate = adaptiveGate(brief, ctx, request);
  const now = yield* DateTime.now;

  const intentGate = gate
    ? IntentGate.make(
        Struct.assign(gate, {
          proposal: ReviewProposal.make({
            proposedAt: now,
            inheritedBase:
              seal.recheckOf !== undefined &&
              requested === undefined &&
              !seal.pinsCommit &&
              !seal.target.usesIndex,
            requestedRef: requestedRef(seal, requested),
          }),
        })
      )
    : undefined;

  const window = intentGate
    ? Window.make({
        createdAt: now,
        budgetMinutes: seal.budgetMinutes,
        deadline: DateTime.add(now, { minutes: 30 }),
      })
    : Window.open(now, seal.budgetMinutes);

  return seal.withWindow(window).withIntent({ brief, intentGate });
});
