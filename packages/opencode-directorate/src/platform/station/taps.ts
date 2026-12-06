import { Effect } from "effect";

import type { ActivationId } from "#platform/activation-id.ts";
import type { HostLocationKey } from "#platform/host/records.ts";

const taps = new Map<HostLocationKey, ActivationId[]>();

export const tapsTable = () => taps;

export const tapping = (location: HostLocationKey, activation: ActivationId) =>
  Effect.sync(() => {
    const tappers = taps.get(location) ?? [];

    if (!tappers.includes(activation)) {
      taps.set(location, [...tappers, activation]);
    }
  });

export const untapping = (
  location: HostLocationKey,
  activation: ActivationId
) =>
  Effect.sync(() => {
    const rest = (taps.get(location) ?? []).filter(
      (tapper) => tapper !== activation
    );

    if (rest.length) {
      taps.set(location, rest);
    } else {
      taps.delete(location);
    }
  });

export const superseded = (
  location: HostLocationKey,
  activation: ActivationId
) => {
  const tappers = taps.get(location) ?? [];

  return tappers.includes(activation) && tappers.at(-1) !== activation;
};
