import { Effect, Schema } from "effect";

import { scopeOf } from "../../../exclusions.ts";
import { reopen } from "../../../feature/ledger/decide.ts";
import { Ledger } from "../../../feature/ledger/entry.ts";
import { driftCleared } from "../../../feature/report/directive.ts";
import {
  carryMarks as carryUnchangedCoverage,
  coverageSummary,
} from "../../../seal/coverage.ts";
import { Seal } from "../../../seal/record.ts";
import { Region } from "../../../seal/region.ts";
import {
  capture,
  changedBetween,
  currentFingerprint,
  repinned,
  retryCaptureOnDrift,
  withBudgetFooter,
} from "../../../seal/seal.ts";
import { movedUnder, ReviewConflict, TargetUnresolved } from "./evidence.ts";
import type { CaptureEvidenceSchema } from "./evidence.ts";

const RefreshSchema = Schema.Struct({
  files: Schema.Array(Schema.String),
  ledger: Ledger,
  newRegions: Schema.Array(Region),
  reopened: Schema.Array(Schema.String),
  seal: Seal,
});

const refreshTarget = Effect.fnUntraced(function* refreshTarget(seal: Seal) {
  const current = yield* currentFingerprint(seal).pipe(
    Effect.mapError(
      (e) =>
        new TargetUnresolved({
          message: `Cannot check freshness: ${e.message}`,
        })
    )
  );

  if (current.unfetched) {
    return yield* new TargetUnresolved({
      message: `${current.unfetched}. Ask the user to fetch it, or call directorate_report to report the review as stale.`,
    });
  }

  return current;
});

const applyRefreshEvidence = (
  seal: Seal,
  ledger: Ledger,
  { captured, changes }: typeof CaptureEvidenceSchema.Type
) => {
  const next = carryUnchangedCoverage(captured, seal);

  const moved = movedUnder(
    seal,
    { captured, changes },
    ledger.entries.map((entry) => ({ entry }))
  );

  const entries = moved.map(({ entry: e, why }) => {
    if (!why || (e.isRefuted && !why.hit)) {
      return { entry: e, reopened: false };
    }

    return {
      entry: reopen(
        e,
        why.gone
          ? `${e.anchor.path} is no longer part of the change; re-verify or refute`
          : `code changed after the seal (${why.files}); re-verify and re-anchor`
      ),
      reopened: true,
    };
  });

  return RefreshSchema.make({
    files: changes.listed,
    ledger: ledger.withEntries(entries.map((r) => r.entry)),
    newRegions: coverageSummary(next).unread,
    reopened: entries.flatMap((r) => (r.reopened ? [r.entry.id] : [])),
    seal: next,
  });
};

export const refreshSeal = Effect.fn("Directorate.refreshSeal")(
  function* refreshSeal(
    seal: Seal,
    ledger: Ledger,
    beforeCapture?: () => Effect.Effect<void>
  ) {
    const unchanged = RefreshSchema.make({
      files: [],
      ledger,
      newRegions: [],
      reopened: [],
      seal,
    });

    const cur = yield* refreshTarget(seal);

    if (cur.fingerprint === seal.fingerprint) {
      return unchanged;
    }

    const captured = yield* capture(
      driftCleared(
        repinned(seal, {
          baseSha: cur.baseSha,
          baseTip: cur.baseTip ?? seal.baseTip,
          description: cur.describing(seal),
          headSha: cur.headSha,
        })
      ),
      scopeOf(seal.target.paths),
      beforeCapture
    ).pipe(
      retryCaptureOnDrift(
        "Files kept changing during refresh (3 attempts). Wait until edits stop, then call directorate_refresh again."
      )
    );

    if (captured.fingerprint === seal.fingerprint) {
      return unchanged;
    }

    const changes = yield* changedBetween(seal, captured);

    return applyRefreshEvidence(seal, ledger, { captured, changes });
  }
);

export const refreshed = Effect.fn("Directorate.refreshed")(function* refreshed<
  E,
>(review: { readonly ledger: Effect.Effect<Ledger, E>; readonly seal: Seal }) {
  const { seal } = review;

  if (seal.refreshes >= 1) {
    return yield* new ReviewConflict({
      message:
        "This seal was already re-contained once. Call directorate_report; it marks the directive stale if the artifact moved again.",
    });
  }

  const r = yield* refreshSeal(seal, yield* review.ledger);

  if (r.seal === seal) {
    return {
      out: yield* withBudgetFooter(
        seal,
        "No drift detected since containment."
      ),
    };
  }

  return {
    ledger: r.ledger,
    out: yield* withBudgetFooter(
      r.seal,
      `Re-contained. Changed: ${r.files.join(", ") || "none"}. Regions to read: ${r.newRegions.map((x) => x.id).join(" ") || "none"}. Reopened for re-verification: ${r.reopened.join(" ") || "none"}.`
    ),
    seal: r.seal,
  };
});
