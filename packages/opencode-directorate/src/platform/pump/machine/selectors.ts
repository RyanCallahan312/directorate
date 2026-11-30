import { Schema } from "effect";

import type { PumpActor } from "./machine.ts";

type PumpSnapshot = ReturnType<PumpActor["getSnapshot"]>;

export const isPumpActive = Schema.is(
  Schema.Struct({ status: Schema.Literal("active") })
);

/** Whether a Pump still takes entries: it is claiming, hydrating, or live. */
export const acceptsEntries = (snapshot: PumpSnapshot) =>
  isPumpActive(snapshot) &&
  (snapshot.matches("claiming") ||
    snapshot.matches("hydrating") ||
    snapshot.matches("live"));

export const isPumpLive = (snapshot: PumpSnapshot) =>
  isPumpActive(snapshot) && snapshot.matches("live");

export const isPumpIdleWithEmptyQueue = (snapshot: PumpSnapshot) =>
  snapshot.matches("live.idle") && snapshot.context.queue.length === 0;
