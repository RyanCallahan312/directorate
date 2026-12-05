import { initialTransition, transition } from "xstate";
import type { EventFromLogic, SnapshotFrom } from "xstate";

import type { Dispatch } from "#dispatch/lifecycle.ts";
import { settlement } from "#dispatch/machine/machine.ts";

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
