import { DateTime, Schema } from "effect";

import { outstandingDispatches } from "../../feature/dispatch/lifecycle.ts";
import type { Seal } from "../../seal/record.ts";
import { DueSchema } from "./protocol.ts";
import type { Held, ReviewInputSchema } from "./protocol.ts";

const NOTHING_DUE = DueSchema.make({
  fresh: false,
  overdue: false,
  reconcile: false,
  vigil: false,
});

export const dueOnStart = (input: typeof ReviewInputSchema.Type) => {
  const { seal } = input;

  return seal === undefined ||
    input.capture !== undefined ||
    input.quiet ||
    seal.reportedAt !== undefined
    ? NOTHING_DUE
    : DueSchema.make({
        fresh: false,
        overdue: false,
        reconcile: input.owed || outstandingDispatches(seal).length > 0,
        vigil: false,
      });
};

export const reviewClockClass = (context: Held) =>
  context.holding.seal.window.filingGraceElapsed(context.at)
    ? "filingGraceElapsed"
    : context.holding.seal.window.phaseAt(DateTime.makeUnsafe(context.at));

export const PendingReviewWork = Schema.TaggedUnion({
  ClearReconcileDebt: {},
  FileAtDeadline: {},
  NothingOwed: {},
  ProbeLiaison: {},
  ReadFreshness: {},
  SettleDispatches: {},
});

export const nextReviewMaintenance = (
  due: typeof DueSchema.Type,
  seal: Seal
) => {
  const { cases } = PendingReviewWork;

  if (due.fresh) {
    return cases.ReadFreshness.make({});
  }

  if (due.overdue) {
    return cases.FileAtDeadline.make({});
  }

  if (due.reconcile) {
    return outstandingDispatches(seal).length > 0
      ? cases.SettleDispatches.make({})
      : cases.ClearReconcileDebt.make({});
  }

  return due.vigil ? cases.ProbeLiaison.make({}) : cases.NothingOwed.make({});
};
