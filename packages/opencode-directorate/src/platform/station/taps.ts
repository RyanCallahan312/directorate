import { Effect, Schema } from "effect";

import type { ActivationId } from "../activation-id.ts";

/** Where every module copy in the process records which activations tap each Location; the version names the shape. */
const TAPS = Symbol.for("@rc312/opencode-directorate/taps@1");

const freshTaps = () => ({ layout: 1, locations: new Map<string, string[]>() });

type Taps = ReturnType<typeof freshTaps>;

const isTaps = (u: unknown): u is Taps =>
  Schema.is(Schema.Struct({ layout: Schema.Literal(1) }))(u);

/**
 * The process's tapping activations, by Location, in the order each first subscribed: the newest one hears its
 * Location's events, and an older one (the old side of an overlapping reload) stops handling them, so the two never
 * pass a writer back and forth over one event.
 */
const taps = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, TAPS)?.value;

  if (isTaps(found)) {
    return found;
  }

  const made = freshTaps();
  Object.defineProperty(globalThis, TAPS, { value: made });

  return made;
};

/** Records that `activation` taps `location`, once: subscribing again keeps its place. */
export const tapping = (location: string, activation: ActivationId) =>
  Effect.sync(() => {
    const { locations } = taps();
    const tappers = locations.get(location) ?? [];

    if (!tappers.includes(activation)) {
      locations.set(location, [...tappers, activation]);
    }
  });

/** `activation` taps `location` no more. */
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

/** Whether a newer activation taps `location` than `activation`: then that one handles the Location's events. */
export const superseded = (location: string, activation: ActivationId) => {
  const tappers = taps().locations.get(location) ?? [];

  return tappers.includes(activation) && tappers.at(-1) !== activation;
};
