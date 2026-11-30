import { Schema } from "effect";

import type { PumpActor } from "./machine.ts";

type PumpSnapshot = ReturnType<PumpActor["getSnapshot"]>;

const isActive = Schema.is(Schema.Struct({ status: Schema.Literal("active") }));

export const isPumpActive = (pump: PumpActor) => isActive(pump.getSnapshot());

/** Whether a Pump still takes entries: it is claiming, hydrating, or live. */
export const acceptsEntries = (pump: PumpActor) => {
  const snapshot = pump.getSnapshot();

  return (
    isActive(snapshot) &&
    (snapshot.matches("claiming") ||
      snapshot.matches("hydrating") ||
      snapshot.matches("live"))
  );
};

export const isPumpLive = (pump: PumpActor) => {
  const snapshot = pump.getSnapshot();

  return isActive(snapshot) && snapshot.matches("live");
};

const isIdleWithEmptyQueue = (snapshot: PumpSnapshot) =>
  snapshot.matches("live.idle") && snapshot.context.queue.length === 0;

export const isPumpQuiet = (
  pump: PumpActor,
  isAggregateQuiet: () => boolean
) => {
  const snapshot = pump.getSnapshot();

  return (
    !isActive(snapshot) ||
    (isIdleWithEmptyQueue(snapshot) && isAggregateQuiet())
  );
};
