import { DateTime, Effect, Schema } from "effect";

import { scopeOf } from "../../../exclusions.ts";
import { Actor } from "../../../feature/agents/agent.ts";
import { unansweredQuestions } from "../../../feature/dispatch/lifecycle.ts";
import { reopen, unresolved } from "../../../feature/ledger/decide.ts";
import {
  CarriedStatusSchema,
  isUnverifiedCarry,
  Ledger,
  nthEntryId,
} from "../../../feature/ledger/entry.ts";
import type { Entry } from "../../../feature/ledger/entry.ts";
import {
  GitHistory,
  IO_CONCURRENCY,
  ProcessIdentity,
} from "../../../platform/platform.ts";
import { carryMarks } from "../../../seal/coverage.ts";
import { Seal } from "../../../seal/record.ts";
import { SealIdSchema } from "../../../seal/seal-id.ts";
import {
  capture,
  changedBetween,
  currentFingerprint,
  depsOf,
  inDependencyDir,
  readable,
  retryCaptureOnDrift,
} from "../../../seal/seal.ts";
import { initialCustody } from "../custody.ts";
import { recheckMinutes } from "../request.ts";
import { Window } from "../window.ts";
import { hostDirectory, sealId } from "./capture.ts";
import {
  CaptureEvidenceSchema,
  movedUnder,
  ReviewConflict,
  TargetUnresolved,
} from "./evidence.ts";

export const recheckable = (prior: Seal) =>
  prior.reportedAt
    ? Effect.void
    : Effect.fail(
        new ReviewConflict({
          message: `${prior.id} has not been reported. Resume it with resume: "${prior.id}" instead of re-checking it.`,
        })
      );

const RecheckRequestSchema = Schema.Struct({
  budgetMinutes: Schema.optional(Schema.Finite),
  id: Schema.optional(SealIdSchema),
  ledger: Ledger,
  owner: Schema.optionalKey(Actor),
  prior: Seal,
  question: Schema.optional(Schema.String),
});

const RecheckSeedSchema = Schema.Struct({
  host: Schema.UndefinedOr(Schema.String),
  id: SealIdSchema,
  pid: Schema.Finite,
  window: Window,
});

const RecheckEvidenceSchema = Schema.Struct({
  ...CaptureEvidenceSchema.fields,
  liveDependencies: Schema.Array(Schema.String),
  seal: Seal,
});

const resolveRecheckEnds = Effect.fnUntraced(function* resolveRecheckEnds(
  prior: Seal
) {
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
  { captured, changes, liveDependencies }: typeof RecheckEvidenceSchema.Type
) => {
  const open = new Set(unresolved(ledger));
  const dependenciesNeedingRecheck = new Set(liveDependencies);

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

const attemptRecheck = (
  input: typeof RecheckRequestSchema.Type,
  { host, id, pid, window }: typeof RecheckSeedSchema.Type,
  beforeCapture?: () => Effect.Effect<void>
) =>
  Effect.gen(function* recheckAttempt() {
    const { prior } = input;
    const ends = yield* resolveRecheckEnds(prior);

    const captured = yield* capture(
      Seal.open(
        {
          ...ends,
          id,
          lensesOff: prior.lensesOff,
          mode: prior.mode,
          postImage: prior.postImage,
          question: input.question ?? prior.question,
          recheckOf: prior.id,
          repo: prior.repo,
          target: prior.target,
        },
        window,
        initialCustody(input.owner, host, pid)
      ),
      scopeOf(prior.target.paths),
      beforeCapture
    );

    const changes = yield* changedBetween(prior, captured);
    const seal = carryMarks(captured, prior, (region) => region.isRead);

    return finishRecheck(prior, input.ledger, {
      captured,
      changes,
      liveDependencies: yield* installedDependenciesNeedingRecheck(
        seal,
        input.ledger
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
