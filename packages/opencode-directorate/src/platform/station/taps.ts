import { Effect, Schema } from "effect";

import type { ActivationId } from "../activation-id.ts";

/** Where every module copy in the process records which activations tap each Location; the version names the shape. */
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

/** Records that `activation` taps `location`, once: subscribing again keeps its place. */
/** This activation taps its Location from now on, keeping the place it first took. */
export const tapping = (location: string, activation: ActivationId) =>
  Effect.sync(() => {
    const { locations } = taps();
    const tappers = locations.get(location) ?? [];

    if (!tappers.includes(activation)) {
      locations.set(location, [...tappers, activation]);
    }
  });

/** `activation` taps `location` no more. */
/** This activation taps its Location no more. */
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
