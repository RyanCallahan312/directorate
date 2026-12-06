import { Effect } from "effect";

import type { ActivationId } from "#platform/activation-id.ts";

const taps = new Map<string, ActivationId[]>();

export const tapsTable = () => taps;

export const tapping = (location: string, activation: ActivationId) =>
  Effect.sync(() => {
    const tappers = taps.get(location) ?? [];

    if (!tappers.includes(activation)) {
      taps.set(location, [...tappers, activation]);
    }
  });

export const untapping = (location: string, activation: ActivationId) =>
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

export const superseded = (location: string, activation: ActivationId) => {
  const tappers = taps.get(location) ?? [];

  return tappers.includes(activation) && tappers.at(-1) !== activation;
};
