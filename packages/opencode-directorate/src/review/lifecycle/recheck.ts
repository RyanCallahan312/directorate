import { DateTime, Effect, Schema } from "effect";

import { Actor } from "#agents/agent.ts";
import { unansweredQuestions } from "#dispatch/obligations.ts";
import { scopeOf } from "#exclusions.ts";
import { reopen, unresolved } from "#ledger/decide.ts";
import {
  CarriedStatusSchema,
  Entry,
  isUnverifiedCarry,
  Ledger,
  nthEntryId,
} from "#ledger/entry.ts";
import {
  GitHistory,
  IO_CONCURRENCY,
  ProcessIdentity,
} from "#platform/platform.ts";
import { initialCustody } from "#review/custody.ts";
import { intentStage, Stage0RequestSchema } from "#review/intent-stage.ts";
import { hostDirectory, sealId } from "#review/lifecycle/capture.ts";
import { recheckMinutes } from "#review/request.ts";
import { Window } from "#review/window.ts";
import { carryMarks } from "#seal/coverage.ts";
import { FileDelta } from "#seal/graph.ts";
import { Seal } from "#seal/record.ts";
import { Changes, isBaseSide, isSealedSide } from "#seal/region.ts";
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

const CaptureEvidenceSchema = Schema.Struct({
  captured: Seal,
  changes: Changes,
});

const EvidenceEntrySchema = Schema.Struct({ entry: Entry });

const movedUnder = <A extends typeof EvidenceEntrySchema.Type>(
  before: Seal,
  { captured, changes }: typeof CaptureEvidenceSchema.Type,
  rows: readonly A[]
) => {
  const changed = new Set(changes.files);

  const inChange = new Set(
    captured.files.filter((f) => f.isChanged).map((f) => f.path)
  );

  return rows.map((row) => {
    const { entry: e } = row;
    const hit = [...depsOf(e)].filter((d) => changed.has(d));

    const gone =
      isSealedSide(e.anchor.side) &&
      before.files.some((f) => f.path === e.anchor.path && f.isChanged) &&
      !inChange.has(e.anchor.path);

    const baseMoved = isBaseSide(e.anchor.side) && changes.baseMoved;

    const why =
      hit.length || gone || baseMoved
        ? { files: hit.join(", ") || "base moved", gone, hit: hit.length > 0 }
        : undefined;

    return { ...row, why };
  });
};

export class ReviewConflict extends Schema.TaggedError<
  ReviewConflict,
  { readonly brand: unique symbol }
>()("ReviewConflict", { message: Schema.String }) {}

class TargetUnresolved extends Schema.TaggedError<
  TargetUnresolved,
  { readonly brand: unique symbol }
>()("TargetUnresolved", { message: Schema.String }) {}

export const recheckable = (prior: Seal) =>
  prior.reportedAt
    ? Effect.void
    : Effect.fail(
        new ReviewConflict({
          message: `${prior.id} has not been reported. File its Directive before re-checking it.`,
        })
      );

const RecheckRequestSchema = Schema.Struct({
  budgetMinutes: Schema.optional(Schema.Finite),
  id: Schema.optional(SealIdSchema),
  intent: Schema.optional(Stage0RequestSchema),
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
  ...CaptureEvidenceSchema.fields,
  cache: FileDelta,
  liveDependencies: Schema.Array(Schema.String),
  parity: ParitySchema,
  seal: Seal,
});

const pinnedEnds = (
  repo: string,
  ends: Pick<PinnedEnds, "baseSha" | "headSha" | "postImage">
) =>
  PinnedEnds.make({
    baseSha: ends.baseSha,
    headSha: ends.headSha,
    postImage: ends.postImage,
    repo,
  });

const refuseSilentCarry = Effect.fnUntraced(function* refuseSilentCarry(
  prior: Seal
) {
  if (!prior.target.pinsLiteralHead(prior.headSha)) {
    return;
  }

  const head = yield* (yield* GitHistory).head(prior.repo);

  if (head === prior.headSha) {
    return;
  }

  return yield* new TargetMismatch({
    message: `${prior.id} pins commit ${prior.headSha.slice(0, 10)}, but HEAD is now ${head.slice(0, 10)}: re-checking that commit again would carry its reads and findings over code the fixes never touched. Pass target with recheck to advance it: {kind: "range", base: "${prior.baseSha}", head: "HEAD"} re-checks the original change with the fixes; {kind: "commit", commit: "HEAD"} only the newest commit; {kind: "commit", commit: "${prior.headSha}"} that commit as it is.`,
  });
});

const explicitRecheckEnds = Effect.fnUntraced(function* explicitRecheckEnds(
  prior: Seal,
  target: typeof Target.Encoded
) {
  const ends = yield* resolveEnds(prior.repo, Target.make(target));

  yield* Effect.fromResult(
    pinnedEnds(prior.repo, prior).parity(pinnedEnds(prior.repo, ends))
  );

  return {
    baseSha: ends.baseSha,
    baseTip: ends.baseTip,
    description: ends.description,
    headSha: ends.headSha,
    postImage: ends.postImage,
    scope: ends.scope,
    target: ends.target,
  };
});

const resolveRecheckEnds = Effect.fnUntraced(function* resolveRecheckEnds(
  prior: Seal
) {
  yield* refuseSilentCarry(prior);

  const pinned = prior.pinsCommit
    ? yield* currentFingerprint(prior).pipe(
        Effect.mapError(
          (e) =>
            new TargetUnresolved({
              message: `Cannot re-resolve ${prior.id}'s target: ${e.message}`,
            })
        ),
        Effect.filterOrElse(
          (c) => !c.unfetched,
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
    scope: scopeOf(prior.target.paths),
    target: prior.target,
  };
});

const installedDependenciesNeedingRecheck = (seal: Seal, ledger: Ledger) =>
  Effect.filter(
    new Set(
      ledger.entries
        .filter((entry) => entry.isConfirmed)
        .flatMap((entry) => [...depsOf(entry)].filter(inDependencyDir))
    ),
    (dependency) =>
      readable(seal, dependency).pipe(
        Effect.match({
          onFailure: () => true,
          onSuccess: (reading) => reading.live,
        })
      ),
    { concurrency: IO_CONCURRENCY }
  );

const carryRecheckEntries = (
  prior: Seal,
  ledger: Ledger,
  {
    cache,
    captured,
    changes,
    liveDependencies,
  }: typeof RecheckEvidenceSchema.Type
) => {
  const open = new Set(unresolved(ledger));
  const dependenciesNeedingRecheck = new Set(liveDependencies);
  const callerStale = new Set(cache.callerStale);

  const carriedStatus = (e: Entry) => {
    if (e.isConfirmed) {
      return CarriedStatusSchema.make("confirmed");
    }

    return open.has(e) ? CarriedStatusSchema.make("unverified") : undefined;
  };

  const eligible = ledger.entries.flatMap((entry) => {
    const status = carriedStatus(entry);

    return status ? [{ entry, status }] : [];
  });

  const moved = movedUnder(prior, { captured, changes }, eligible);

  const reopenReason = ({ entry, status, why }: (typeof moved)[number]) => {
    const affectedDependencies = [...depsOf(entry)].filter((dependency) =>
      dependenciesNeedingRecheck.has(dependency)
    );

    if (isUnverifiedCarry(status)) {
      return `unverified in ${prior.id}; decide it on the current code`;
    }

    if (why?.gone) {
      return `${entry.anchor.path} is no longer part of the change since ${prior.id}; decide whether it is resolved`;
    }

    if (why) {
      return `code it rests on changed since ${prior.id} (${why.files}); decide whether it is still present (re-anchor) or resolved`;
    }

    const staleCallers = [...depsOf(entry)].filter((dependency) =>
      callerStale.has(dependency)
    );

    if (staleCallers.length) {
      return `it rests on ${staleCallers.join(", ")}, which import${staleCallers.length === 1 ? "s" : ""} code whose exported signature changed since ${prior.id} (${cache.signatureMoved.join(", ")}); decide whether it is still present (re-anchor) or resolved`;
    }

    return affectedDependencies.length
      ? `it rests on installed dependencies read from disk (${affectedDependencies.join(", ")}), which may have changed since ${prior.id}; decide whether it is still present (re-anchor) or resolved`
      : undefined;
  };

  return moved.map((row, i) => {
    const next = row.entry.carriedAs(nthEntryId(i + 1), row.status);
    const reason = reopenReason(row);

    return reason === undefined
      ? { entry: next, kept: true }
      : { entry: reopen(next, reason), kept: false };
  });
};

const finishRecheck = (
  prior: Seal,
  priorLedger: Ledger,
  evidence: typeof RecheckEvidenceSchema.Type
) => {
  const { changes, seal } = evidence;
  const carried = carryRecheckEntries(prior, priorLedger, evidence);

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

const attemptRecheck = Effect.fnUntraced(function* attemptRecheck(
  input: typeof RecheckRequestSchema.Type,
  { host, id, pid, window }: typeof RecheckSeedSchema.Type,
  beforeCapture?: () => Effect.Effect<void>
) {
  const { prior } = input;

  const { scope, ...ends } = input.target
    ? yield* explicitRecheckEnds(prior, input.target)
    : yield* resolveRecheckEnds(prior);

  const sealed = yield* capture(
    Seal.open(
      {
        ...ends,
        id,
        lensesOff: prior.lensesOff,
        mode: prior.mode,
        question: input.question ?? prior.question,
        recheckOf: prior.id,
        repo: prior.repo,
      },
      window,
      initialCustody(input.owner, host, pid)
    ),
    scope,
    beforeCapture
  );

  const captured = yield* withDeltaNode(sealed, prior);
  const cache = yield* fileDelta(captured, prior);
  const listed = yield* changedBetween(prior, captured);

  const marked = carryMarks(
    captured,
    prior,
    (region) => region.isRead && !cache.callerStale.includes(region.file)
  );

  const seal = input.intent ? yield* intentStage(marked, input.intent) : marked;

  const changes = Changes.make({
    ...listed,
    files: [
      ...new Set([...listed.files, ...cache.fresh, ...cache.dropped]),
    ].toSorted(),
  });

  return finishRecheck(prior, input.ledger, {
    cache,
    captured,
    changes,
    liveDependencies: yield* installedDependenciesNeedingRecheck(
      seal,
      input.ledger
    ),
    parity: yield* Effect.fromResult(
      pinnedEnds(prior.repo, prior).parity(pinnedEnds(prior.repo, captured))
    ),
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
      input.budgetMinutes ?? recheckMinutes(prior.mode)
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
