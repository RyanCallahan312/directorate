import { Schema } from "effect";
import type { SnapshotFrom } from "xstate";

import { releaseQueued } from "../protocol.ts";
import type { holdingMachine } from "./machine.ts";

type HoldingSnapshot = SnapshotFrom<typeof holdingMachine>;

const activeStatus = Schema.is(
  Schema.Struct({ status: Schema.Literal("active") })
);

export const holdingIsLive = (snapshot: HoldingSnapshot) =>
  activeStatus(snapshot);

export const holdingStopped = (snapshot: HoldingSnapshot) =>
  !holdingIsLive(snapshot);

export const placementSettled = (snapshot: HoldingSnapshot) =>
  !snapshot.matches("placing");

export const leaseWasPlaced = (snapshot: HoldingSnapshot) =>
  snapshot.matches("holding") ||
  snapshot.matches("beating") ||
  snapshot.matches("releasing");

export const leaseWasLost = (snapshot: HoldingSnapshot) =>
  snapshot.matches("lost");

export const holdingAcceptsUsers = (snapshot: HoldingSnapshot) =>
  holdingIsLive(snapshot) &&
  !snapshot.matches("releasing") &&
  !releaseQueued(snapshot.context.placement);

export const placementEvidence = (snapshot: HoldingSnapshot) =>
  snapshot.context.placement;
