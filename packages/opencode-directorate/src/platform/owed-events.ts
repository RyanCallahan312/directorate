import { Duration, Effect, Schema } from "effect";

import type { HostEvent } from "./station.ts";
import { currentEpochMillis } from "./stored.ts";
import type { EpochMillis } from "./stored.ts";

/** Where every module copy in the process keeps the events a review never got; the version names the shape. */
const OWED = Symbol.for("@rc312/opencode-directorate/owed-events@2");

/** How many owed events the process keeps, every Location's together: the oldest goes first. */
const OWED_KEPT = 512;

/**
 * How long an owed event is kept for its Location's next tap: one whose Location never comes back goes after it. Its
 * review was marked owed a reconciliation as the event was owed, so its next writer reconciles from the host's record.
 */
export const OWED_FOR = Duration.minutes(10);

/** One owed event: the host event as the host sent it, the Location whose tap owes it, and when it was owed. */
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

/**
 * The process's owed events, oldest first: host events (plain data, as the host sent them) whose review write a drain,
 * a stand-down, or a handover cut off before it ran, each with the Location whose tap heard it. A reconciliation from the
 * host's record does not recover what such an event carried (a follow-up's queueing, delivery, or cancellation in a
 * child's inbox), so the tap of whichever activation hears that Location's events next applies them again, before its
 * next event and as it subscribes. Another Location's tap never takes them: its review write would claim, and pull to
 * its own activation, a review no demand of its own asked for.
 */
const owedEvents = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, OWED)?.value;

  if (isOwedEvents(found)) {
    return found;
  }

  const made = freshOwed();
  Object.defineProperty(globalThis, OWED, { value: made });

  return made;
};

/** Whether an entry owed at `at` is still kept at `now`. */
const keptAt = (now: typeof EpochMillis.Type) => (entry: OwedEntry) =>
  now - entry.at < Duration.toMillis(OWED_FOR);

/**
 * Owes the review's share of `event` again for the tap of Location `location`: its write never ran. That Location's
 * next tap applies it again, ahead of new events; a review's share is idempotent, so one applied twice changes nothing
 * the second time. Kept OWED_FOR at most, and OWED_KEPT across the process.
 */
export const oweEvent = (location: string, event: HostEvent) =>
  Effect.gen(function* owe() {
    const now = yield* currentEpochMillis;
    const owed = owedEvents();

    owed.entries = [
      ...owed.entries.filter(keptAt(now)),
      owedEntry(now, event, location),
    ].slice(-OWED_KEPT);
  });

/**
 * Takes Location `location`'s owed events still kept, oldest first: the tap that applies them again owns them from
 * then on. Every other Location's stay owed; any entry past OWED_FOR goes.
 */
export const takeOwed = (location: string) =>
  Effect.gen(function* take() {
    const now = yield* currentEpochMillis;
    const owed = owedEvents();
    const kept = owed.entries.filter(keptAt(now));

    owed.entries = kept.filter((entry) => entry.location !== location);

    return kept.filter((entry) => entry.location === location);
  });

/** Owes `entries` again, ahead of what was owed since, as they were: a replay that ran out of time leaves them owed. */
export const oweAgain = (entries: readonly OwedEntry[]) =>
  Effect.sync(() => {
    const owed = owedEvents();

    owed.entries = [...entries, ...owed.entries].slice(-OWED_KEPT);
  });
