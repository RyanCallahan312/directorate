import { Effect, Schema } from "effect";

import type { ActivationId } from "#platform/activation-id.ts";

const TAPS = Symbol.for("@rc312/opencode-directorate/taps@1");

const freshTaps = () => ({ layout: 1, locations: new Map<string, string[]>() });

type Taps = ReturnType<typeof freshTaps>;

const isTaps = (u: unknown): u is Taps =>
  Schema.is(Schema.Struct({ layout: Schema.Literal(1) }))(u);

const taps = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, TAPS)?.value;

  if (isTaps(found)) {
    return found;
  }

  const made = freshTaps();
  Object.defineProperty(globalThis, TAPS, { value: made });

  return made;
};

export const tapping = (location: string, activation: ActivationId) =>
  Effect.sync(() => {
    const { locations } = taps();
    const tappers = locations.get(location) ?? [];

    if (!tappers.includes(activation)) {
      locations.set(location, [...tappers, activation]);
    }
  });

export const untapping = (location: string, activation: ActivationId) =>
  Effect.sync(() => {
    const { locations } = taps();

    const rest = (locations.get(location) ?? []).filter(
      (tapper) => tapper !== activation
    );

    if (rest.length) {
      locations.set(location, rest);
    } else {
      locations.delete(location);
    }
  });

export const superseded = (location: string, activation: ActivationId) => {
  const tappers = taps().locations.get(location) ?? [];

  return tappers.includes(activation) && tappers.at(-1) !== activation;
};
