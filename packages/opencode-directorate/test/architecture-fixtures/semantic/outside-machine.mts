import type { SnapshotFrom } from "xstate";

import type { shipMachine } from "../../../src/workflow/ship/machine/machine.ts";

type ShipSnapshot = SnapshotFrom<typeof shipMachine>;

export const inspected = (snapshot: ShipSnapshot) => snapshot.context.accepted;

export const forwarded = <A,>(
  snapshot: ShipSnapshot,
  select: (value: ShipSnapshot) => A
) => select(snapshot);
