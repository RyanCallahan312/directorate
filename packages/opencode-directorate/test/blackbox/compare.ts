import { isDeepStrictEqual } from "node:util";

import { identity } from "./identity.ts";
import type { RawEvent, RawTrace } from "./trace.ts";

export interface TraceDifference {
  readonly reason: string;
  readonly barrier?: number;
  readonly step?: number;
  readonly subject?: string;
  readonly base?: RawEvent;
  readonly candidate?: RawEvent;
}

type Identity = Exclude<
  ReturnType<typeof identity>,
  { readonly error: string }
>;

type Side = "base" | "candidate";

type EventDiff = Pick<TraceDifference, "base" | "candidate">;

const at = (
  reason: string,
  barrier: number,
  events: EventDiff
): TraceDifference => {
  const event = events.base ?? events.candidate;

  return event
    ? { barrier, reason, step: event.step, subject: event.subject, ...events }
    : { barrier, reason };
};

const causalError = (seen: Map<string, number>, event: RawEvent) => {
  for (const { phase, key } of event.causal ?? []) {
    const intent = phase === "intent" || phase === "attempt";

    const edge = intent
      ? "intent before admission attempt"
      : "commit before answer";

    const identityKey = JSON.stringify([edge, key]);

    if (phase === "intent" || phase === "commit") {
      seen.set(identityKey, event.order);
    } else if ((seen.get(identityKey) ?? Infinity) >= event.order) {
      return `violated ${edge} (${key})`;
    } else if (phase === "answer") {
      seen.delete(identityKey);
    }
  }
};

interface FilingEvent extends RawEvent {
  readonly filing: NonNullable<RawEvent["filing"]>;
}

const filingEvent = (event: RawEvent): event is FilingEvent =>
  event.filing !== undefined;

const replayError = (trace: RawTrace, side: Side, barrier: number) => {
  const notices = trace.events.filter(filingEvent);
  const fresh = new Set(trace.freshIds.map(({ value }) => value));
  const wronglyFresh = notices.find(({ filing }) => fresh.has(filing.id));

  if (wronglyFresh) {
    return at(`${side}: filing notice ID is not fresh`, barrier, {
      [side]: wronglyFresh,
    });
  }

  const witness = trace.filingReplay;

  if (!witness) {
    return;
  }

  const matches = notices.filter(
    ({ filing }) => filing.seal === witness.seal && filing.at === witness.at
  );

  const [first, admitted, replay] = matches;

  if (
    matches.length === 3 &&
    first?.filing.phase === "attempt" &&
    admitted?.filing.phase === "admitted" &&
    replay?.filing.phase === "attempt" &&
    first.filing.id === admitted.filing.id &&
    first.filing.id === replay.filing.id
  ) {
    return;
  }

  const event = replay ?? first ?? admitted;

  return at(
    `${side}: filing replay requires two raw attempts with the same ID and one admission`,
    barrier,
    event ? { [side]: event } : {}
  );
};

const project = (trace: RawTrace, ids: Identity, side: Side) => {
  const intervals = [];
  const seen = new Map<string, number>();
  let lanes = new Map<string, RawEvent[]>();
  let previous = -1;

  for (const event of trace.events) {
    const { order } = event;

    if (!Number.isSafeInteger(order) || order <= previous) {
      return at(`${side}: non-monotonic observation order`, intervals.length, {
        [side]: event,
      });
    }

    previous = order;
    const error = causalError(seen, event);

    if (error) {
      return at(`${side}: ${error}`, intervals.length, { [side]: event });
    }

    // Native readFileString is diagnostic, not a host call or a durable change.
    if (event.kind === "fs.read") {
      continue;
    }

    if (event.kind === "barrier") {
      intervals.push({ boundary: event, lanes });
      lanes = new Map();
    } else {
      const subject =
        event.kind === "reply"
          ? `reply:${event.step}`
          : ids.text(event.subject);

      const lane = lanes.get(subject);

      if (lane) {
        lane.push(event);
      } else {
        lanes.set(subject, [event]);
      }
    }
  }

  intervals.push({ boundary: undefined, lanes });

  return replayError(trace, side, intervals.length - 1) ?? intervals;
};

// These observations name a script operation (storage.scan names its activation).
// Other effects get the recorder's cursor at observation, not the caller's step.
const scriptOrigins = new Set([
  "barrier",
  "hook.callback",
  "host.leaseLoss",
  "host.lifecycle",
  "host.seed",
  "reply",
  "step",
  "storage.scan",
]);

const canonical = (event: RawEvent, ids: Identity) => ({
  causal: event.causal?.map(({ phase, key }) => ({
    key: ids.text(key),
    phase,
  })),
  data: ids.value(event.data, event.kind),
  filing: event.filing,
  kind: event.kind,
  step: scriptOrigins.has(event.kind) ? event.step : undefined,
  subject: ids.text(event.subject),
});

type Projection = Extract<ReturnType<typeof project>, readonly unknown[]>;

const compareIntervals = (
  oldIntervals: Projection,
  newIntervals: Projection,
  before: Identity,
  after: Identity
) => {
  const diff = (
    barrier: number,
    reason: string,
    old?: RawEvent,
    next?: RawEvent
  ) =>
    isDeepStrictEqual(
      old && canonical(old, before),
      next && canonical(next, after)
    )
      ? undefined
      : at(reason, barrier, {
          ...(old && { base: old }),
          ...(next && { candidate: next }),
        });

  for (
    let index = 0;
    index < Math.max(oldIntervals.length, newIntervals.length);
    index += 1
  ) {
    const left = oldIntervals[index];
    const right = newIntervals[index];

    const boundary = diff(
      index,
      "quiescence boundary differs",
      left?.boundary,
      right?.boundary
    );

    if (boundary) {
      return boundary;
    }

    for (const key of new Set([
      ...(left?.lanes.keys() ?? []),
      ...(right?.lanes.keys() ?? []),
    ])) {
      const oldEvents = left?.lanes.get(key) ?? [];
      const newEvents = right?.lanes.get(key) ?? [];

      for (
        let offset = 0;
        offset < Math.max(oldEvents.length, newEvents.length);
        offset += 1
      ) {
        const difference = diff(
          index,
          "ordered observation differs",
          oldEvents[offset],
          newEvents[offset]
        );

        if (difference) {
          return difference;
        }
      }
    }
  }
};

export const compareTraces = (
  base: RawTrace,
  candidate: RawTrace
): TraceDifference | undefined => {
  const before = identity(base);
  const after = identity(candidate);

  if ("error" in before) {
    return { reason: `base: ${before.error}` };
  }

  if ("error" in after) {
    return { reason: `candidate: ${after.error}` };
  }

  const oldIntervals = project(base, before, "base");

  if ("reason" in oldIntervals) {
    return oldIntervals;
  }

  const newIntervals = project(candidate, after, "candidate");

  if ("reason" in newIntervals) {
    return newIntervals;
  }

  const difference = compareIntervals(
    oldIntervals,
    newIntervals,
    before,
    after
  );

  if (difference) {
    return difference;
  }

  if (!isDeepStrictEqual(base.filingReplay, candidate.filingReplay)) {
    return { reason: "raw filing witness differs" };
  }

  if (!isDeepStrictEqual(before.origins, after.origins)) {
    return { reason: "fresh identity origins differ" };
  }

  if (base.deadLetters !== candidate.deadLetters) {
    return {
      reason: `dead letters differ: ${base.deadLetters} vs ${candidate.deadLetters}`,
    };
  }

  return undefined;
};
