import type { EffectActor } from "@xstate/effect";
import { Schema } from "effect";

import type { activationMachine } from "#platform/mailroom/activation/machine/machine.ts";

export type ActivationSnapshot = ReturnType<
  EffectActor<typeof activationMachine>["getSnapshot"]
>;

const hasActiveStatus = Schema.is(
  Schema.Struct({ status: Schema.Literal("active") })
);

export const isActivationActive = (snapshot: ActivationSnapshot) =>
  hasActiveStatus(snapshot);

export const isActivationOpen = (snapshot: ActivationSnapshot) =>
  snapshot.matches("open");

export const isActivationQuiet = (snapshot: ActivationSnapshot) =>
  !snapshot.hasTag("busy");

export const isActivationDrained = (snapshot: ActivationSnapshot) =>
  snapshot.matches("drained");

export const isActivationOpenOrFenced = (snapshot: ActivationSnapshot) =>
  snapshot.matches("open") ||
  snapshot.matches("fenced") ||
  snapshot.matches("drained");

export const isStandDownComplete = (snapshot: ActivationSnapshot) =>
  !snapshot.matches("standingDown") && !snapshot.matches("fenced");
