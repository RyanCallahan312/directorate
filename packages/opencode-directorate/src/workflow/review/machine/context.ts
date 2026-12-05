import { DateTime } from "effect";

import { isLaunching } from "../../../feature/dispatch/lifecycle.ts";
import type { RequestId } from "../../../platform/platform.ts";
import { EpochMillis } from "../../../platform/stored.ts";
import type { StoreVersion } from "../../../records/records.ts";
import type { Seal } from "../../../seal/record.ts";
import { LaunchOriginSchema, ReviewHoldingSchema } from "../protocol.ts";
import type {
  FilingRequestSchema,
  Held,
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
}: typeof ReviewInputSchema.Type) =>
  capture === undefined
    ? heldRecord(seal, version)
    : ReviewHoldingSchema.cases.Capturing.make({ requestId: capture });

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

export const recordLaunch = (
  context: ReviewContext,
  { call, parent }: typeof LaunchOriginSchema.Type
) => ({
  launches: [
    ...context.launches.filter((launch) => launch.call !== call),
    LaunchOriginSchema.make({ call, parent }),
  ],
});

export const applyCommitted = (context: Held, done: Transacted): Held => ({
  ...context,
  at: done.at,
  holding:
    done.seal === undefined || done.version === undefined
      ? context.holding
      : ReviewHoldingSchema.cases.Held.make({
          seal: done.seal,
          version: done.version,
        }),
});

export const deadlineOf = (seal: Seal) =>
  EpochMillis.make(DateTime.toEpochMillis(seal.deadline));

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

export const admitFiling = <C extends ReviewContext>(
  context: C,
  filing: typeof FilingRequestSchema.Type
) => ({
  context: { ...context, accepted: filing.requestId },
  input: { filing },
});

export const unserved = (requestIds: readonly RequestId[]) => ({
  line: undefined,
  requestIds,
  served: false,
});
