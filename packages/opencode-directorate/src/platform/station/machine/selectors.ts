import { waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Effect, Predicate, Schema } from "effect";

import { MailroomClosed } from "../../mailroom.ts";
import {
  StandbyInputSchema,
  StandingSchema,
  StationNotReady,
} from "../protocol.ts";
import type { stationMachine } from "./machine.ts";

type StationActor = EffectActor<typeof stationMachine>;

export type StationSnapshot = ReturnType<StationActor["getSnapshot"]>;

/** Whether the Station still runs: a stopped one serves nothing. */
export const stationRunning = Schema.is(
  Schema.Struct({ status: Schema.Literal("active") })
);

export const stationQuiescent = (snapshot: StationSnapshot) =>
  !snapshot.hasTag("busy");

export const toolsReady = (snapshot: StationSnapshot) =>
  snapshot.hasTag("ready");

export const hooksServing = (snapshot: StationSnapshot) =>
  snapshot.matches("active");

const serviceUnavailable = (snapshot: StationSnapshot) =>
  snapshot.matches("standby") ||
  snapshot.matches("draining") ||
  snapshot.matches("closed");

export const toolDispositionKnown = (snapshot: StationSnapshot) =>
  toolsReady(snapshot) ||
  snapshot.matches({ active: { boot: "failed" } }) ||
  serviceUnavailable(snapshot);

export const hookDispositionKnown = (snapshot: StationSnapshot) =>
  hooksServing(snapshot) || serviceUnavailable(snapshot);

export const stationClosing = new MailroomClosed({ key: "the Directorate" });

export const untilStationDecides = (
  actor: StationActor,
  decided: (snapshot: StationSnapshot) => boolean
) =>
  waitFor(
    actor,
    (snapshot) => !stationRunning(snapshot) || decided(snapshot)
  ).pipe(
    Effect.mapError(() => stationClosing),
    Effect.filterOrFail(stationRunning, () => stationClosing)
  );

export const stationStarting = new StationNotReady({
  message:
    "The Directorate is still starting: it is taking its server lease and adopting this Location's reviews. Try again in a moment.",
});

const bootFailed = new StationNotReady({
  message:
    "The Directorate could not finish adopting this Location's reviews and ships; it tries again every 15 seconds. Try again shortly.",
});

const isStandbyInput = Schema.is(StandbyInputSchema);

export const toolRefusal = (snapshot: StationSnapshot) => {
  if (hooksServing(snapshot)) {
    return bootFailed;
  }

  const inputs = snapshot.getInputs();

  return snapshot.matches("standby") &&
    Predicate.hasProperty(inputs, "stationStandby") &&
    isStandbyInput(inputs.stationStandby)
    ? StandingSchema.match(inputs.stationStandby.standing, {
        Refused: (refused) => refused.error,
        Unavailable: (failed) => failed.error,
      })
    : stationClosing;
};
