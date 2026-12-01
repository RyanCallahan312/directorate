import { DateTime } from "effect";

import { isLaunching } from "../../../feature/dispatch/lifecycle.ts";
import { RequestIdSchema } from "../../../platform/platform.ts";
import type { RequestId } from "../../../platform/platform.ts";
import { EpochMillis } from "../../../platform/stored.ts";
import { sameVersion } from "../../../records/records.ts";
import type { StoreVersion } from "../../../records/records.ts";
import type { Seal } from "../../../seal/record.ts";
import { OVERDUE_REASON } from "../logic.ts";
import {
  AutoReportRequestSchema,
  LaunchOriginSchema,
  ReviewHoldingSchema,
} from "../protocol.ts";
import type {
  FilingRequestSchema,
  ForeignOutcomeSchema,
  ForeignTurnSchema,
  Held,
  RefreshRequestSchema,
  ReviewContext,
  ReviewInputSchema,
  TakeOriginSchema,
  Transacted,
} from "../protocol.ts";

export const holds = (context: ReviewContext): context is Held =>
  ReviewHoldingSchema.guards.Held(context.holding);

export const heldRecord = (
  seal: Seal | undefined,
  version: StoreVersion | undefined
) =>
  seal === undefined || version === undefined
    ? ReviewHoldingSchema.cases.Unheld.make({})
    : ReviewHoldingSchema.cases.Held.make({ seal, version });

export const holdingAtStart = ({
  seal,
  version,
  capture,
}: typeof ReviewInputSchema.Type) => {
  const holding = heldRecord(seal, version);

  return ReviewHoldingSchema.guards.Held(holding)
    ? holding
    : ReviewHoldingSchema.cases.Capturing.make({
        requestId: capture ?? RequestIdSchema.make(""),
      });
};

const RECENT_ORIGIN_RECEIPTS = 16;

export const launchesOf = (seal: Seal | undefined) => {
  const owner = seal?.ownerSession;

  return seal === undefined || owner === undefined
    ? []
    : seal.children
        .filter(isLaunching)
        .map((run) =>
          LaunchOriginSchema.make({ call: run.call, parent: owner })
        );
};

export const applyCommitted = (context: Held, done: Transacted): Held => ({
  ...context,
  at: done.at,
  holding: ReviewHoldingSchema.cases.Held.make({
    seal: done.seal ?? context.holding.seal,
    version: done.version ?? context.holding.version,
  }),
});

export const deadlineOf = (seal: Seal) =>
  EpochMillis.make(DateTime.toEpochMillis(seal.deadline));

export const windowMoved = (context: Held, done: Transacted) =>
  done.seal !== undefined &&
  deadlineOf(done.seal) !== deadlineOf(context.holding.seal);

export const reported = (context: Held) =>
  context.holding.seal.reportedAt !== undefined;

export const tookOrigin = <C extends ReviewContext>(
  context: C,
  { call, requestId }: typeof TakeOriginSchema.Type
): C =>
  context.launches.some((l) => l.call === call)
    ? {
        ...context,
        launches: context.launches.filter((l) => l.call !== call),
        taken: [...context.taken, requestId].slice(-RECENT_ORIGIN_RECEIPTS),
      }
    : context;

export const OVERDUE_FILING = AutoReportRequestSchema.make({
  abandonedBy: undefined,
  reason: OVERDUE_REASON,
  requestId: undefined,
});

export const admitFiling = <C extends ReviewContext>(
  context: C,
  filing: typeof FilingRequestSchema.Type
) => ({
  context: { ...context, accepted: filing.requestId ?? context.accepted },
  input: { filing },
});

export const admitRefresh = (refresh: typeof RefreshRequestSchema.Type) => ({
  context: { accepted: refresh.requestId },
  input: { refresh },
});

export const unserved = (requestIds: readonly RequestId[]) => ({
  line: undefined,
  requestIds,
  served: false,
});

export const matchesForeignTurn = (
  reserved: typeof ForeignTurnSchema.Type,
  completed: typeof ForeignOutcomeSchema.Type
) =>
  completed.holder === reserved.holder &&
  completed.turn === reserved.turn &&
  sameVersion(completed.version, reserved.version);
