import { Schema } from "effect";

import { reopen, unresolved } from "#ledger/decide.ts";
import {
  CarriedStatusSchema,
  isUnverifiedCarry,
  nthEntryId,
} from "#ledger/entry.ts";
import type { Entry, Ledger } from "#ledger/entry.ts";
import { FileDelta } from "#seal/graph.ts";
import { Seal } from "#seal/record.ts";
import { Changes, isBaseSide, isSealedSide } from "#seal/region.ts";
import { depsOf } from "#seal/seal.ts";

/** What a re-check learned about the code a carried entry rests on. */
export const CarryEvidenceSchema = Schema.Struct({
  cache: FileDelta,
  captured: Seal,
  changes: Changes,
  liveDependencies: Schema.Array(Schema.String),
});

/**
 * The entries a re-check carries from `prior`'s ledger: each confirmed or still-open entry, renumbered, kept when
 * nothing it rests on moved and reopened with the first reason that applies otherwise.
 */
export const carriedEntries = (
  prior: Seal,
  ledger: Ledger,
  {
    cache,
    captured,
    changes,
    liveDependencies,
  }: typeof CarryEvidenceSchema.Type
) => {
  const open = new Set(unresolved(ledger));
  const movedEvidence = changes.movedEvidence ?? [];
  const changed = new Set([...changes.files, ...movedEvidence]);
  const callerStale = new Set(cache.callerStale);
  const live = new Set(liveDependencies);

  const wasChanged = new Set(
    prior.files.filter((f) => f.isChanged).map((f) => f.path)
  );

  const inChange = new Set(
    captured.files.filter((f) => f.isChanged).map((f) => f.path)
  );

  const carriedStatus = (e: Entry) => {
    if (e.isConfirmed) {
      return CarriedStatusSchema.make("confirmed");
    }

    return open.has(e) ? CarriedStatusSchema.make("unverified") : undefined;
  };

  /** Why a carried entry needs a new decision, in precedence order; none keeps it. */
  const reopenReason = (
    entry: Entry,
    status: typeof CarriedStatusSchema.Type
  ) => {
    if (isUnverifiedCarry(status)) {
      return `unverified in ${prior.id}; decide it on the current code`;
    }

    const { anchor } = entry;

    if (
      isSealedSide(anchor.side) &&
      wasChanged.has(anchor.path) &&
      !inChange.has(anchor.path)
    ) {
      return `${anchor.path} is no longer part of the change since ${prior.id}; decide whether it is resolved`;
    }

    const deps = [...depsOf(entry)];
    const hit = deps.filter((d) => changed.has(d));

    if (hit.length || (isBaseSide(anchor.side) && changes.baseMoved)) {
      return `code it rests on changed since ${prior.id} (${hit.join(", ") || "base moved"}); decide whether it is still present (re-anchor) or resolved`;
    }

    const outside = captured.pinsCommit
      ? []
      : deps.filter((d) => !captured.target.includes(d) && !live.has(d));

    if (outside.length) {
      return `the selected snapshot cannot verify supporting files outside scope (${outside.join(", ")}); re-check the premise before relying on it`;
    }

    const staleCallers = deps.filter((d) => callerStale.has(d));

    if (staleCallers.length) {
      return `it rests on ${staleCallers.join(", ")}, which import${staleCallers.length === 1 ? "s" : ""} code whose exported signature changed since ${prior.id} (${cache.signatureMoved.join(", ")}); decide whether it is still present (re-anchor) or resolved`;
    }

    const installed = deps.filter((d) => live.has(d));

    return installed.length
      ? `it rests on installed dependencies read from disk (${installed.join(", ")}), which may have changed since ${prior.id}; decide whether it is still present (re-anchor) or resolved`
      : undefined;
  };

  return ledger.entries
    .flatMap((entry) => {
      const status = carriedStatus(entry);

      return status ? [{ entry, status }] : [];
    })
    .map(({ entry, status }, i) => {
      const next = entry.carriedAs(nthEntryId(i + 1), status);
      const reason = reopenReason(entry, status);

      return reason === undefined
        ? { entry: next, kept: true }
        : { entry: reopen(next, reason), kept: false };
    });
};
