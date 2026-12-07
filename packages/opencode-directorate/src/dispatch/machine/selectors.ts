import { initialTransition, transition } from "xstate";
import type { EventFromLogic, SnapshotFrom } from "xstate";

import { settlement } from "#dispatch/machine/machine.ts";
import type { Dispatch } from "#dispatch/run.ts";

type SettlementSnapshot = SnapshotFrom<typeof settlement>;

export type SettlementEvent = EventFromLogic<typeof settlement>;

export const settlementRun = (snapshot: SettlementSnapshot) =>
  snapshot.matches("withdrawn") ? undefined : snapshot.context.run;

export const isRestoredLaunch = (snapshot: SettlementSnapshot) =>
  snapshot.matches({ outstanding: "launching" });

export const stepRun = (run: Dispatch, event: SettlementEvent) => {
  const [restored] = initialTransition(settlement, { run });
  const [next] = transition(settlement, restored, event);

  return settlementRun(next);
};
