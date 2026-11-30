import type { SnapshotFrom } from "xstate";

import type { settlement } from "./machine.ts";

type SettlementSnapshot = SnapshotFrom<typeof settlement>;

export const settlementRun = (snapshot: SettlementSnapshot) =>
  snapshot.matches("withdrawn") ? undefined : snapshot.context.run;

export const isRestoredLaunch = (snapshot: SettlementSnapshot) =>
  snapshot.matches({ outstanding: "launching" });
