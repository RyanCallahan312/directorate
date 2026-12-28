import { Struct, DateTime, Effect, Schema } from "effect";

import { Actor } from "#agents/agent.ts";
import { unansweredQuestions } from "#dispatch/obligations.ts";
import { Ledger, LensSchema } from "#ledger/entry.ts";
import {
  GitHistory,
  IO_CONCURRENCY,
  ProcessIdentity,
} from "#platform/platform.ts";
import { initialCustody } from "#review/custody.ts";
import { intentStage, Stage0RequestSchema } from "#review/intent-stage.ts";
import { hostDirectory, sealId } from "#review/lifecycle/capture.ts";
import {
  CarryEvidenceSchema,
  carriedEntries,
} from "#review/lifecycle/carry.ts";
import { recheckMinutes } from "#review/request.ts";
import { Window } from "#review/window.ts";
import { carryMarks } from "#seal/coverage.ts";
import { Seal } from "#seal/record.ts";
import { Changes } from "#seal/region.ts";
import { SealIdSchema } from "#seal/seal-id.ts";
import {
  capture,
  changedBetween,
  currentFingerprint,
  depsOf,
  fileDelta,
  inDependencyDir,
  readable,
  resolveEnds,
  retryCaptureOnDrift,
  withDeltaNode,
} from "#seal/seal.ts";
import {
  isAdvanced,
  ParitySchema,
  PinnedEnds,
  TargetMismatch,
} from "#seal/target-parity.ts";
import { Target } from "#seal/target.ts";
import { builtInProfile } from "#settings/file.ts";

export class ReviewConflict extends Schema.TaggedError<
  ReviewConflict,
  { readonly brand: unique symbol }
>()("ReviewConflict", { message: Schema.String }) {}

class TargetUnresolved extends Schema.TaggedError<
  TargetUnresolved,
  { readonly brand: unique symbol }
>()("TargetUnresolved", { message: Schema.String }) {}

export const recheckable = (prior: Seal) =>
  prior.reportedAt && !prior.planning
    ? Effect.void
    : Effect.fail(
        new ReviewConflict({
          message: prior.planning
            ? `${prior.id} was never confirmed. Start a fresh review or re-check the original reported seal.`
            : `${prior.id} has not been reported. File its Directive before re-checking it.`,
        })
      );

const RecheckRequestSchema = Schema.Struct({
  budgetMinutes: Schema.optional(Schema.Finite),
  id: Schema.optional(SealIdSchema),
  intent: Stage0RequestSchema,
  ledger: Ledger,
  owner: Schema.optionalKey(Actor),
  prior: Seal,
  question: Schema.optional(Schema.String),
  target: Schema.optional(Schema.toEncoded(Target)),
});

const RecheckSeedSchema = Schema.Struct({
  host: Schema.UndefinedOr(Schema.String),
  id: SealIdSchema,
  pid: Schema.Finite,
  window: Window,
});

const RecheckEvidenceSchema = Schema.Struct({
  ...CarryEvidenceSchema.fields,
  parity: ParitySchema,
  seal: Seal,
});

const pinnedEnds = (
  repo: string,
  ends: Pick<Seal, "baseSha" | "headSha" | "postImage" | "target">
) =>
  PinnedEnds.make({
    baseSha: ends.baseSha,
    baseImage: ends.target.baseImage,
    since: ends.target.since,
    headSha: ends.headSha,
    postImage: ends.postImage,
    repo,
  });

const refuseSilentCarry = Effect.fnUntraced(function* refuseSilentCarry(
  prior: Seal
) {
  if (!prior.target.pinsLiteralHead(prior.headSha)) {
    return yield* Effect.undefined;
  }

  const head = yield* (yield* GitHistory).head(prior.repo);

  if (head === prior.headSha) {
    return yield* Effect.undefined;
  }

  if (prior.target.wholeFiles) {
    return yield* new TargetMismatch({
      message: `${prior.id} pins commit ${prior.headSha.slice(0, 10)}, but HEAD is now ${head.slice(0, 10)}. Pass target: {kind: "paths", head: "HEAD"} to advance the snapshot.`,
    });
  }

  return yield* new TargetMismatch({
    message: `${prior.id} pins commit ${prior.headSha.slice(0, 10)}, but HEAD is now ${head.slice(0, 10)}: re-checking that commit again would carry its reads and findings over code the fixes never touched. Pass target with recheck to advance it: {kind: "range", base: "${prior.baseSha}", head: "HEAD"} re-checks the original change with the fixes; {kind: "commit", commit: "HEAD"} only the newest commit; {kind: "commit", commit: "${prior.headSha}"} that commit as it is.`,
  });
});

const explicitRecheckEnds = Effect.fnUntraced(function* explicitRecheckEnds(
  prior: Seal,
  target: Target
) {
  if (prior.target.wholeFiles !== target.wholeFiles) {
    return yield* new TargetMismatch({
      message:
        "A re-check cannot switch between a snapshot and a diff. Start a new review instead.",
    });
  }

  const selected = yield* Effect.fromResult(target.within(prior.target)).pipe(
    Effect.mapError((message) => new TargetMismatch({ message }))
  );

  return yield* resolveEnds(prior.repo, selected);
});

const resolveRecheckEnds = Effect.fnUntraced(function* resolveRecheckEnds(
  prior: Seal
) {
  yield* refuseSilentCarry(prior);

  if (prior.target.usesIndex || (prior.target.wholeFiles && prior.pinsCommit)) {
    return yield* resolveEnds(prior.repo, prior.target);
  }

  const pinned = prior.pinsCommit
    ? yield* currentFingerprint(prior).pipe(
        Effect.mapError(
          (e) =>
            new TargetUnresolved({
              message: `Cannot re-resolve ${prior.id}'s target: ${e.message}`,
            })
        ),
        Effect.filterOrElse(
          (c) => !(c.unfetched !== undefined && c.unfetched !== ""),
          (c) =>
            Effect.fail(
              new TargetUnresolved({
                message: `${c.unfetched}. Ask the user to fetch it, then re-check again.`,
              })
            )
        )
      )
    : undefined;

  const headSha =
    pinned?.headSha ?? (yield* (yield* GitHistory).head(prior.repo));

  return {
    baseSha: pinned?.baseSha ?? prior.baseSha,
    baseTip: pinned?.baseTip ?? prior.baseTip,
    description: pinned?.describing(prior) ?? prior.description,
    headSha,
    postImage: prior.postImage,
    target: prior.target,
  };
});

const installedDependenciesNeedingRecheck = (
  seal: Seal,
  cited: ReadonlySet<string>
) =>
  Effect.filter(
    [...cited].filter(inDependencyDir),
    (dependency) =>
      readable(seal, dependency).pipe(
        Effect.match({
          onFailure: () => true,
          onSuccess: (reading) => reading.live,
        })
      ),
    { concurrency: IO_CONCURRENCY }
  );

const finishRecheck = (
  prior: Seal,
  priorLedger: Ledger,
  evidence: typeof RecheckEvidenceSchema.Type
) => {
  const { changes, seal } = evidence;
  const carried = carriedEntries(prior, priorLedger, evidence);

  const ledger = Ledger.make({
    entries: carried.map((c) => c.entry),
    notes: [],
  });

  return {
    ledger,
    out: {
      advanced: isAdvanced(evidence.parity),
      cache: evidence.cache,
      files: changes.listed,
      kept: carried.flatMap((c) => (c.kept ? [c.entry.id] : [])),
      ledger,
      reopened: carried.flatMap((c) => (c.kept ? [] : [c.entry.id])),
      seal,
      unanswered: [
        ...new Set([
          ...priorLedger.notes.filter((n) => n.isUnanswered).map((n) => n.text),
          ...unansweredQuestions(prior, priorLedger),
        ]),
      ],
    },
    seal,
  };
};

const knownLens = Schema.is(LensSchema);

const recheckProfile = (prior: Seal) =>
  prior.profile ?? {
    ...builtInProfile(prior.mode),
    name: prior.mode,
    lenses: { disabled: prior.lensesOff?.filter(knownLens) ?? [] },
  };

const attemptRecheck = Effect.fnUntraced(function* attemptRecheck(
  input: typeof RecheckRequestSchema.Type,
  { host, id, pid, window }: typeof RecheckSeedSchema.Type,
  beforeCapture?: () => Effect.Effect<void>
) {
  const { prior } = input;

  const ends = input.target
    ? yield* explicitRecheckEnds(prior, Target.make(input.target))
    : yield* resolveRecheckEnds(prior);

  // Why: refuse a mismatched target before capture; capture keeps these ends, so this is also the re-check's parity.
  const parity = yield* Effect.fromResult(
    pinnedEnds(prior.repo, prior).parity(pinnedEnds(prior.repo, ends))
  );

  const sealed = yield* capture(
    Seal.open(
      Struct.assign(ends, {
        id,
        lensesOff: prior.lensesOff,
        mode: prior.mode,
        profile: recheckProfile(prior),
        question: input.question ?? prior.question,
        recheckOf: prior.id,
        repo: prior.repo,
      }),
      window,
      initialCustody(input.owner, host, pid)
    ),
    beforeCapture,
    input.target ? undefined : prior
  );

  const { node, seal: captured } = yield* withDeltaNode(sealed, prior);
  const cache = yield* fileDelta(node, prior);

  const cited = new Set(
    input.ledger.entries
      .filter((entry) => entry.isConfirmed)
      .flatMap((entry) => [...depsOf(entry)])
  );

  const listed = yield* changedBetween(prior, captured, cited);

  const marked = carryMarks(
    captured,
    prior,
    (region) => region.isRead && !cache.callerStale.includes(region.file)
  );

  const liveDependencies = yield* installedDependenciesNeedingRecheck(
    marked,
    cited
  );

  const seal = yield* intentStage(marked, input.intent, input.target);

  const changes = Changes.make(
    Struct.assign(listed, {
      files: [
        ...new Set([...listed.files, ...cache.fresh, ...cache.dropped]),
      ].toSorted(),
    })
  );

  return finishRecheck(prior, input.ledger, {
    cache,
    captured,
    changes,
    liveDependencies,
    parity,
    seal,
  });
});

export const prepareRecheckCapture = Effect.fn("Directorate.rechecking")(
  function* prepareRecheckCapture(
    input: typeof RecheckRequestSchema.Type,
    beforeCapture?: () => Effect.Effect<void>
  ) {
    const { prior } = input;
    yield* recheckable(prior);
    const host = yield* hostDirectory;
    const { pid } = yield* ProcessIdentity;
    const createdAt = yield* DateTime.now;
    const id = input.id ?? (yield* sealId(createdAt));

    const window = Window.open(
      createdAt,
      input.budgetMinutes ??
        prior.profile?.recheck_budget_minutes ??
        recheckMinutes(prior.mode)
    );

    return {
      attempt: attemptRecheck(
        input,
        { host, id, pid, window },
        beforeCapture
      ).pipe(
        retryCaptureOnDrift(
          "Files kept changing while sealing (3 attempts). Wait until edits stop, then seal again."
        )
      ),
      id,
    };
  }
);
