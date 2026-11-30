import { Duration, Effect, Schema } from "effect";

import type { HostEvent } from "./station.ts";
import { currentEpochMillis } from "./stored.ts";
import type { EpochMillis } from "./stored.ts";

const OWED = Symbol.for("@rc312/opencode-directorate/owed-events@2");

const OWED_KEPT = 512;

export const OWED_FOR = Duration.minutes(10);

const owedEntry = (at: number, event: HostEvent, location: string) => ({
  at,
  event,
  location,
});

type OwedEntry = ReturnType<typeof owedEntry>;

const freshOwed = () => ({ entries: Array.of<OwedEntry>(), layout: 2 });

type OwedEvents = ReturnType<typeof freshOwed>;

const isOwedEvents = (u: unknown): u is OwedEvents =>
  Schema.is(Schema.Struct({ layout: Schema.Literal(2) }))(u);

const owedEvents = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, OWED)?.value;

  if (isOwedEvents(found)) {
    return found;
  }

  const made = freshOwed();
  Object.defineProperty(globalThis, OWED, { value: made });

  return made;
};

const keptAt = (now: typeof EpochMillis.Type) => (entry: OwedEntry) =>
  now - entry.at < Duration.toMillis(OWED_FOR);

export const oweEvent = (location: string, event: HostEvent) =>
  Effect.gen(function* owe() {
    const now = yield* currentEpochMillis;
    const owed = owedEvents();

    owed.entries = [
      ...owed.entries.filter(keptAt(now)),
      owedEntry(now, event, location),
    ].slice(-OWED_KEPT);
  });

export const takeOwed = (location: string) =>
  Effect.gen(function* take() {
    const now = yield* currentEpochMillis;
    const owed = owedEvents();
    const kept = owed.entries.filter(keptAt(now));

    owed.entries = kept.filter((entry) => entry.location !== location);

    return kept.filter((entry) => entry.location === location);
  });

export const oweAgain = (entries: readonly OwedEntry[]) =>
  Effect.sync(() => {
    const owed = owedEvents();

    owed.entries = [...entries, ...owed.entries].slice(-OWED_KEPT);
  });
