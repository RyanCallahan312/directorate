// Station: one per Location activation, the activation's own lifecycle. It takes the single-server lease before any
// writer runs (a second server stays on standby, its hooks inert and its tools refused, and takes over once the holder
// goes), then, leased, boots (adopting this Location's open reviews, running ships, and interrupted bindings), taps the
// host's session events one at a time (each heard by the ship loop, then applied to the review, before the next is
// pulled), and guards the lease (losing it stops every writer at once). Closing the activation, or the host's
// `location.shutdown`, drains it. Each of its states commands the Mailroom's activation machine, the one answer to
// whether the activation takes commands: granted, it resumes; deposed, it stands down; draining, it is fenced.
//
//   leasing ──granted──▶ active ( boot: scanning ⇄ failed → ready
//      │ refused / failed     ‖ tap: subscribing (opening → marking → idle ⇄ handling) ⇄ backoff ‖ lease: holding )
//      ▼                                  │ lease lost                     │ location.shutdown
//   standby ──after 15 s──▶ leasing       ▼                                ▼
//                                      deposing ──▶ standby             draining ──▶ closed
//
// The lease is given up only after every writer of the activation has stopped: on deposition once the Mailroom stood
// down (the Station stops waiting after 30 seconds; the lease waits on), and on close once its drain ended, even past
// the close's 30-second cap (the lease's scope forks from the Mailroom's `afterDrain`, never from the activation's own).
//
// Station sits in the lowest band: what it does through the slices above it is a port, StationDuties, that the
// composition root provides.
import type { Plugin } from "@opencode/plugin/effect";
import { Location } from "@opencode/schema/location";
import {
  createEffectActor,
  createEffectEventStreamLogic,
  createEffectLogic,
  setupEffect,
  waitFor,
} from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Pull,
  Schema,
  Scope,
  Stream,
} from "effect";

import { ActivationIdSchema } from "./activation-id.ts";
import type { ActivationId } from "./activation-id.ts";
import { Claims } from "./claims.ts";
import { beforeHookDeadline } from "./hook-deadline.ts";
import { SessionIdSchema } from "./host-id.ts";
import { locationKey } from "./host-record.ts";
import { Host } from "./host.ts";
import {
  CLOSE_DEADLINE,
  Mailroom,
  MailroomClosed,
  TOOL_DEADLINE,
} from "./mailroom.ts";
import { currentEpochMillis } from "./stored.ts";
import type { EpochMillis } from "./stored.ts";
import { Gate } from "./tool.ts";

/** How often a server on standby checks the lease again, and a failed boot scan runs again. */
export const STANDBY_RECHECK = "15 seconds";

/** How long the tap waits before subscribing again after the host's event stream ended or failed. */
export const TAP_BACKOFF = "5 seconds";

/**
 * How long one share of one event (the ship loop's, or the review's) may hold the tap. Past it, the share is cancelled
 * and its aggregates are marked to reconcile from the host's record, so one busy aggregate never stalls every other's.
 */
export const SHARE_DEADLINE = Duration.seconds(30);

/** How many host event ids the process remembers, so an event two activations both hear is handled once. */
const HEARD_KEPT = 512;

/** Another OpenCode server process holds the lease: the text a model or user reads in place of a refused tool. */
export class ServerElsewhere extends Schema.TaggedError<
  ServerElsewhere,
  { readonly brand: unique symbol }
>()("ServerElsewhere", {
  host: Schema.optionalKey(Schema.String),
  pid: Schema.Finite,
}) {
  override get message() {
    const on = this.host === undefined ? "" : ` on ${this.host}`;

    return `The Directorate is already running in OpenCode server process ${this.pid}${on}; this server stays on standby and takes over once that process exits. Use the Directorate in that server, or stop it.`;
  }
}

/** The lease could not be read or taken at all (the state root is unwritable): this server stays on standby. */
export class LeaseUnavailable extends Schema.TaggedError<
  LeaseUnavailable,
  { readonly brand: unique symbol }
>()("LeaseUnavailable", { message: Schema.String }) {}

/** The activation is not ready for a tool or command yet: it is still starting, or its boot scan failed. */
export class StationNotReady extends Schema.TaggedError<
  StationNotReady,
  { readonly brand: unique symbol }
>()("StationNotReady", { message: Schema.String }) {}

/** This activation holds the lease; `token` names the grant to `StationDuties.lost`. */
export class Leased extends Schema.TaggedClass<
  Leased,
  { readonly brand: unique symbol }
>()("Leased", { token: Schema.String }) {}

/** A live holder in another process keeps the lease. */
export class Refused extends Schema.TaggedClass<
  Refused,
  { readonly brand: unique symbol }
>()("Refused", {
  host: Schema.optionalKey(Schema.String),
  pid: Schema.Finite,
}) {
  get error() {
    return this.host === undefined
      ? new ServerElsewhere({ pid: this.pid })
      : new ServerElsewhere({ host: this.host, pid: this.pid });
  }
}

/** Taking the lease failed outright. */
export class Unavailable extends Schema.TaggedClass<
  Unavailable,
  { readonly brand: unique symbol }
>()("Unavailable", { message: Schema.String }) {
  get error() {
    return new LeaseUnavailable({
      message: `The Directorate cannot take its server lease (${this.message}); this server stays on standby and tries again.`,
    });
  }
}

const StandingSchema = Schema.Union([Refused, Unavailable]).pipe(
  Schema.toTaggedUnion("_tag")
);

const OutcomeSchema = Schema.Union([Leased, Refused, Unavailable]).pipe(
  Schema.toTaggedUnion("_tag")
);

const isLeased = OutcomeSchema.isAnyOf(["Leased"]);

/** One of the host's events, as the tap hears it. */
export type HostEvent = Stream.Success<
  ReturnType<Plugin.Context["event"]["subscribe"]>
>;

/** A share of one host event: the ship loop's (`hear`), or the review's (`apply`). */
export const ShareSchema = Schema.Literals(["ship", "review"]);

export type Share = typeof ShareSchema.Type;

/** Whether a share is the ship loop's. */
export const isShipShare = Schema.is(ShareSchema.pick(["ship"]));

/** How a share is named in the log. */
const SHARE_NAMES = Schema.Record(ShareSchema, Schema.String).make({
  review: "review",
  ship: "ship loop",
});

/**
 * What Station does through the slices above it. `acquire` takes the lease in the scope it runs in (Station closes that
 * scope once the grant is lost), `lost` completes once the grant no longer holds, `holder` names the live holder in
 * another process, if any, `boot` adopts this Location's live work and cleans up old seals (a failure is retried),
 * `gap` reconciles that work from the host's records each time the event stream (re)starts and may have missed events
 * (`resubscribed` is false the first time), `subscribe` opens the host's event stream, `hear` is the ship loop's share
 * of one event and `apply` the review's, heard in that order. A share is done once what the event carries is committed
 * or owned by its aggregate's writer (admitted into the ship's inbox, which a stopping ship hands to its next writer;
 * queued on the review's Pump, whose loss owes the event again), and fails otherwise; `missed` then marks exactly the
 * aggregates that share touches to reconcile from the host's record, as it does after a share ran past its deadline.
 */
export const stationDuties = (
  acquire: Effect.Effect<Leased | Refused, unknown, Scope.Scope>,
  lost: (token: string) => Effect.Effect<void>,
  boot: Effect.Effect<void, unknown>,
  gap: (resubscribed: boolean) => Effect.Effect<void>,
  subscribe: Stream.Stream<HostEvent, unknown>,
  hear: (event: HostEvent) => Effect.Effect<void, unknown>,
  apply: (event: HostEvent) => Effect.Effect<void, unknown>,
  holder: Effect.Effect<Option.Option<Refused>, unknown>,
  missed: (share: Share, event: HostEvent) => Effect.Effect<void>
) => ({ acquire, apply, boot, gap, hear, holder, lost, missed, subscribe });

/** Station's port: the composition root provides it from the slices. */
export class StationDuties extends Context.Service<
  StationDuties,
  ReturnType<typeof stationDuties>
>()("directorate/StationDuties") {}

/** Where every module copy in the process remembers the host event ids it heard; the version names the shape. */
const HEARD = Symbol.for("@rc312/opencode-directorate/heard@1");

const freshHeard = () => ({
  ids: new Set<string>(),
  layout: 1,
  order: Array.of<string>(),
});

type Heard = ReturnType<typeof freshHeard>;

const isHeard = (u: unknown): u is Heard =>
  Schema.is(Schema.Struct({ layout: Schema.Literal(1) }))(u);

/** The process's ring of heard event ids, installed by the first copy that asks. */
const heard = () => {
  const found = Object.getOwnPropertyDescriptor(globalThis, HEARD)?.value;

  if (isHeard(found)) {
    return found;
  }

  const made = freshHeard();
  Object.defineProperty(globalThis, HEARD, { value: made });

  return made;
};

/** True the first time the process hears `id`: an event two activations both hear is handled by the first, wholly. */
const firstHearing = (id: string) => {
  const ring = heard();

  if (ring.ids.has(id)) {
    return false;
  }

  ring.ids.add(id);
  ring.order.push(id);

  for (const old of ring.order.splice(
    0,
    Math.max(0, ring.order.length - HEARD_KEPT)
  )) {
    ring.ids.delete(old);
  }

  return true;
};

/**
 * The Location key of the tap whose share of an event runs on this fiber, if any: what an event that share owes again is
 * recorded under, so only a tap of the same Location applies it again.
 */
export const TappedAt = Context.Reference<Option.Option<string>>(
  "directorate/TappedAt",
  { defaultValue: () => Option.none() }
);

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
const oweAgain = (entries: readonly OwedEntry[]) =>
  Effect.sync(() => {
    const owed = owedEvents();

    owed.entries = [...entries, ...owed.entries].slice(-OWED_KEPT);
  });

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
const tapping = (location: string, activation: ActivationId) =>
  Effect.sync(() => {
    const { locations } = taps();
    const tappers = locations.get(location) ?? [];

    if (!tappers.includes(activation)) {
      locations.set(location, [...tappers, activation]);
    }
  });

/** `activation` taps `location` no more. */
const untapping = (location: string, activation: ActivationId) =>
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
const superseded = (location: string, activation: ActivationId) => {
  const tappers = taps().locations.get(location) ?? [];

  return tappers.includes(activation) && tappers.at(-1) !== activation;
};

/** A child session's creation: its parent is hinted before anyone hears the event. */
const decodeCreated = Schema.decodeUnknownOption(
  Schema.Struct({
    data: Schema.Struct({
      parentID: SessionIdSchema,
      sessionID: SessionIdSchema,
    }),
    type: Schema.Literal("session.created"),
  })
);

/** A session's deletion: its parent hint goes, once both shares heard it. */
const decodeDeleted = Schema.decodeUnknownOption(
  Schema.Struct({
    data: Schema.Struct({ sessionID: SessionIdSchema }),
    type: Schema.Literal("session.deleted"),
  })
);

/** The host closing a Location; one that names none is this subscription's. */
const decodeShutdown = Schema.decodeUnknownOption(
  Schema.Struct({
    location: Schema.optional(Location.Ref),
    type: Schema.Literal("location.shutdown"),
  })
);

const decodeId = Schema.decodeUnknownOption(
  Schema.Struct({ id: Schema.String })
);

const decodeType = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.String })
);

/**
 * Until when the replay before the event in hand may run: what is left of the window the subscription opened, for its
 * first event, or SHARE_DEADLINE from now.
 */
const replayUntil = (window: number | undefined) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now) =>
      window !== undefined && now <= window
        ? window
        : now + Duration.toMillis(SHARE_DEADLINE)
    )
  );

/** Reports faults even when the scope interrupts the worker, without recovering cancellation. */
const recoverReconciliation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
        ? Effect.logWarning(
            "[directorate] could not reconcile after the event stream",
            exit.cause
          )
        : Effect.void
    ),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      () => Effect.undefined
    )
  );

/**
 * What a Station's effects reach outside its context: the lease's scope, the tap's items and their gates, and the
 * Station's own scope, where an event's reconciliation mark runs without holding the tap. The lease's scope forks from
 * `outlasting`, which closes only once every writer of the activation has stopped.
 */
const deskOf = (
  outlasting: Scope.Scope,
  station: Scope.Scope,
  location: string,
  activation: ActivationId
) => {
  let leaseScope = Option.none<Scope.Closeable>();
  let count = 0;

  /** The tap's items not yet handled, by number, with the gate that lets the next one be pulled. */
  const items = new Map<
    number,
    readonly [event: Option.Option<HostEvent>, gate: Deferred.Deferred<true>]
  >();

  let last = Option.none<Deferred.Deferred<true>>();

  /** Marks the aggregates `share` of `event` touches to reconcile, without holding the tap. */
  const missed = (share: Share, event: HostEvent) =>
    StationDuties.use((duties) => duties.missed(share, event)).pipe(
      Effect.forkIn(station),
      Effect.asVoid
    );

  /**
   * One share of `event`, bounded by `deadline` (SHARE_DEADLINE unless less is left): a failure or an overrun marks
   * what it touched to reconcile.
   */
  const shared = <R>(
    share: Share,
    event: HostEvent,
    effect: Effect.Effect<void, unknown, R>,
    deadline: Duration.Duration = SHARE_DEADLINE
  ) =>
    effect.pipe(
      Effect.timeout(deadline),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning(
            `[directorate] the ${SHARE_NAMES[share]}'s share of a ${Option.match(
              decodeType(event),
              { onNone: () => "session", onSome: ({ type }) => type }
            )} event failed or ran past ${Duration.format(deadline)}; it reconciles from the host's record`,
            cause
          ).pipe(Effect.andThen(missed(share, event)))
      )
    );

  /** The review's share of `event`, as this Location's tap: an event it owes again is this Location's. */
  const applied = (event: HostEvent) =>
    StationDuties.use((duties) => duties.apply(event)).pipe(
      Effect.provideService(TappedAt, Option.some(location))
    );

  /**
   * The review's share of each of this Location's owed events, again, oldest first, until `until` (epoch millis): each
   * is bounded by what is left, and one that fails again reconciles. Those it had no time for stay owed, for the next
   * pass; so do those a stop interrupted it before.
   */
  const replay = (until: number) =>
    Effect.gen(function* replaying() {
      const owed = yield* takeOwed(location);
      let next = 0;

      yield* Effect.gen(function* each() {
        while (next < owed.length) {
          const left = until - (yield* Clock.currentTimeMillis);
          const entry = owed[next];

          if (left <= 0 || entry === undefined) {
            return;
          }

          yield* shared(
            "review",
            entry.event,
            applied(entry.event),
            Duration.min(SHARE_DEADLINE, Duration.millis(left))
          );

          // Only once its share returned: a stop that interrupts it leaves the event in hand owed too.
          next += 1;
        }
      }).pipe(
        Effect.ensuring(Effect.suspend(() => oweAgain(owed.slice(next))))
      );
    });

  return {
    /** Takes the lease in a scope of its own, kept while the grant holds and closed when it does not. */
    acquire: Effect.gen(function* acquire() {
      const duties = yield* StationDuties;
      const mailroom = yield* Mailroom;
      const scope = yield* Scope.fork(outlasting, "sequential");

      const outcome = yield* duties.acquire.pipe(
        Scope.provide(scope),
        Effect.catchCause((cause) =>
          Effect.succeed(Unavailable.make({ message: Cause.pretty(cause) }))
        )
      );

      if (isLeased(outcome)) {
        leaseScope = Option.some(scope);
        yield* mailroom.resume;
      } else {
        yield* Scope.close(scope, Exit.void);
      }

      return outcome;
    }),
    /**
     * Handles one item: a child's parent is hinted, then, unless a newer activation taps this Location or another one
     * heard the event first, the ship loop hears it and the review applies it, each bounded. True for this Location's
     * shutdown, which only drains.
     */
    route: (item: number, window: number | undefined) =>
      Effect.gen(function* route() {
        const duties = yield* StationDuties;
        const claims = yield* Claims;

        const found = Option.flatten(
          Option.map(Option.fromNullishOr(items.get(item)), ([event]) => event)
        );

        if (Option.isNone(found)) {
          return false;
        }

        const event = found.value;
        const created = decodeCreated(event);

        if (Option.isSome(created)) {
          yield* claims.hintParent(
            created.value.data.sessionID,
            created.value.data.parentID
          );
        }

        const shutdown = decodeShutdown(event);

        if (Option.isSome(shutdown)) {
          const named = shutdown.value.location;

          return named === undefined || locationKey(named) === location;
        }

        if (superseded(location, activation)) {
          return false;
        }

        // What a review never got comes before what happened since, within what is left of the replay window.
        yield* replay(yield* replayUntil(window));

        const id = decodeId(event);

        if (Option.isSome(id) && !firstHearing(id.value.id)) {
          return false;
        }

        yield* shared("ship", event, duties.hear(event));
        yield* shared("review", event, applied(event));

        const deleted = decodeDeleted(event);

        if (Option.isSome(deleted)) {
          yield* claims.dropParentHint(deleted.value.data.sessionID);
        }

        return false;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "[directorate] could not handle a session event",
            cause
          ).pipe(Effect.as(false))
        )
      ),
    /** Lets the tap pull the item after `item`. */
    settle: (item: number) =>
      Effect.suspend(() => {
        const found = items.get(item);
        items.delete(item);

        return found
          ? Deferred.succeed(found[1], true).pipe(Effect.asVoid)
          : Effect.void;
      }),
    /**
     * Reconciles the gap since the last subscription, then replays this Location's owed events, within one window,
     * SHARE_DEADLINE from now: when it closes (epoch millis), which the first event's replay shares. The gap goes first
     * and never waits for an aggregate; one that outlasts the window finishes on the Station's scope, behind the stream,
     * so it is never dropped. The replay gets what is left; what it had no time for stays owed.
     */
    subscribed: (resubscribed: boolean) =>
      Effect.gen(function* subscribed() {
        const duties = yield* StationDuties;

        const until =
          (yield* Clock.currentTimeMillis) + Duration.toMillis(SHARE_DEADLINE);

        const gap = yield* duties.gap(resubscribed).pipe(
          // The worker reports its own faults: marking may already have stopped waiting.
          recoverReconciliation,
          Effect.forkIn(station, { startImmediately: true })
        );

        const left = until - (yield* Clock.currentTimeMillis);

        const marked = yield* Fiber.join(gap).pipe(
          Effect.timeoutOption(Duration.millis(Math.max(0, left)))
        );

        if (Option.isNone(marked)) {
          yield* Effect.logWarning(
            `[directorate] reconciling after the event stream ran past ${Duration.format(SHARE_DEADLINE)}; it goes on behind the stream, and the owed events wait for the next event`
          );
        }

        return yield* replay(until).pipe(
          Effect.as(until),
          recoverReconciliation
        );
      }),
    /** The lease's scope, taken out of the desk: whoever takes it closes it once the writers have stopped. */
    surrender: Effect.sync(() => {
      const held = leaseScope;
      leaseScope = Option.none();

      return held;
    }),
    /**
     * The host's events, one item per pull: first the subscription itself (once it is open, the gap since the last one
     * is reconciled while new events wait), then each event, the next pulled from the host only once the one before it
     * was handled, so the host never runs ahead of what this activation applied.
     */
    tap: Effect.gen(function* tap() {
      const duties = yield* StationDuties;
      const scope = yield* Effect.scope;

      const pull = yield* Stream.toPull(
        duties.subscribe.pipe(
          Stream.tapCause((cause) =>
            Effect.logWarning(
              "[directorate] the host's event stream failed; subscribing again in 5 seconds",
              cause
            )
          )
        )
      );

      // The first pull opens the subscription now and holds whatever the host sends while the gap is reconciled.
      let first = Option.some(
        yield* pull.pipe(
          Pull.catchDone(() => Effect.undefined),
          Effect.forkIn(scope, { startImmediately: true })
        )
      );

      let buffered: HostEvent[] = [];
      last = Option.none();

      /** Numbers an item and gates the pull after it. */
      const gated = (event: Option.Option<HostEvent>) =>
        Effect.gen(function* numbered() {
          count += 1;

          const gate = yield* Deferred.make<true>();
          items.set(count, [event, gate]);
          last = Option.some(gate);

          return count;
        });

      const opened = yield* gated(Option.none());

      return Stream.make({ item: opened, type: "SUBSCRIBED" as const }).pipe(
        Stream.concat(
          Stream.unfold(undefined, () =>
            Effect.gen(function* next() {
              if (Option.isSome(last)) {
                yield* Deferred.await(last.value);
              }

              if (!buffered.length) {
                const pending = first;
                first = Option.none();

                const chunk = Option.isSome(pending)
                  ? yield* Fiber.join(pending.value)
                  : yield* pull.pipe(Pull.catchDone(() => Effect.undefined));

                if (chunk === undefined) {
                  return;
                }

                buffered = [...chunk];
              }

              const [event, ...rest] = buffered;
              buffered = rest;

              if (event === undefined) {
                return;
              }

              const item = yield* gated(Option.some(event));

              return [{ item, type: "ITEM" as const }, undefined] as const;
            })
          )
        )
      );
    }).pipe(Stream.unwrap),
    /** This activation taps its Location from now on, keeping the place it first took. */
    tapping: tapping(location, activation),
    /** This activation taps its Location no more. */
    untapping: untapping(location, activation),
  };
};

class StationDesk extends Context.Service<
  StationDesk,
  ReturnType<typeof deskOf>
>()("directorate/StationDesk") {}

const acquireLogic = createEffectLogic({
  effect: StationDesk.use((desk) => desk.acquire),
});

const guardLogic = createEffectLogic({
  effect: ({ input }) =>
    StationDuties.use((duties) => duties.lost(input.lease)),
  schemas: { input: Schema.Struct({ lease: Schema.String }) },
});

/** The boot's wait for a stand-down still draining ran out: the scan fails, and runs again 15 seconds later. */
const stillStandingDown = new StationNotReady({
  message: `The last stand-down was still draining after ${Duration.format(CLOSE_DEADLINE)}: a writer of it has not stopped yet.`,
});

/**
 * The boot scan, once the activation takes commands again: a stand-down still draining (the lease was lost, then taken
 * again before every writer stopped) is waited for, since a writer the boot adopts meanwhile would be refused, but at
 * most CLOSE_DEADLINE, as every waiter on a writer's stop is; the writers' own stop is not hurried. A boot whose wait
 * ran out, or whose adoptions the activation refused, fails; a failure is logged, tools are refused (StationNotReady)
 * meanwhile, and the scan runs again 15 seconds later.
 */
const bootLogic = createEffectLogic({
  effect: Effect.gen(function* boot() {
    const mailroom = yield* Mailroom;
    const duties = yield* StationDuties;

    const opened = yield* mailroom.opened.pipe(
      Effect.timeoutOrElse({
        duration: CLOSE_DEADLINE,
        orElse: () => Effect.fail(stillStandingDown),
      })
    );

    if (!opened) {
      return yield* new MailroomClosed({ key: "the Directorate" });
    }

    yield* duties.boot;
  }).pipe(
    Effect.tapCause((cause) =>
      Effect.logWarning(
        "[directorate] the boot scan failed; it runs again in 15 seconds",
        cause
      )
    )
  ),
});

/** When the window the last subscription opened closes (epoch millis), until its first event used it; none outside it. */
const WindowSchema = Schema.UndefinedOr(Schema.Finite);

/**
 * Reconciles what the stream may have missed before this subscription, unless a newer activation taps the Location:
 * the gap first marks every aggregate to reconcile (it never waits for one to come up, and one that outlasts the window
 * finishes behind the stream, so it is never skipped), then this Location's events a review never got are applied
 * again with what is left. Both share one SHARE_DEADLINE, which the first event's own replay shares too, so new events
 * wait for them 30 seconds at most; an owed event the replay had no time for stays owed for the next event's. Its
 * output is when that window closes, which the Station keeps for its first event.
 */
const markLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* mark() {
      const desk = yield* StationDesk;

      const replaced = yield* desk.tapping.pipe(
        Effect.map(() => superseded(input.location, input.activation)),
        recoverReconciliation
      );

      if (replaced !== false) {
        return;
      }

      return yield* desk.subscribed(input.resubscribed);
    }),
  schemas: {
    input: Schema.Struct({
      activation: ActivationIdSchema,
      location: Schema.String,
      resubscribed: Schema.Boolean,
    }),
    output: WindowSchema,
  },
});

const eventsLogic = createEffectEventStreamLogic(
  Stream.unwrap(StationDesk.use((desk) => Effect.succeed(desk.tap)))
);

const ItemSchema = Schema.Struct({ item: Schema.Finite });

const routeLogic = createEffectLogic({
  effect: ({ input }) =>
    StationDesk.use((desk) => desk.route(input.item, input.window)),
  schemas: {
    input: Schema.Struct({ item: Schema.Finite, window: WindowSchema }),
  },
});

/** The standing of a server that lost its lease to nobody it can name. */
const lostLease = Unavailable.make({ message: "this server lost its lease" });

/**
 * Stands the activation down at once (every writer stops, a commit in flight finishing first), gives the lease up once
 * they all have, and names who holds it now for the tools refused on standby. The Station waits for the writers at most
 * 30 seconds; the lease waits for them however long it takes.
 */
const deposeLogic = createEffectLogic({
  effect: Effect.gen(function* depose() {
    const mailroom = yield* Mailroom;
    const desk = yield* StationDesk;
    const duties = yield* StationDuties;

    yield* Effect.logWarning(
      "[directorate] this server lost its lease: every writer stops until it holds the lease again"
    );
    yield* desk.untapping;

    const lease = yield* desk.surrender;

    // The stand-down, then the lease, on the activation's own fiber: the Station's wait is capped, theirs is not.
    const stoodDown = yield* mailroom.detach(
      mailroom.suspend.pipe(
        Effect.andThen(
          Option.match(lease, {
            onNone: () => Effect.void,
            onSome: (scope) => Scope.close(scope, Exit.void),
          })
        ),
        Effect.uninterruptible
      )
    );

    const done = yield* Fiber.join(stoodDown).pipe(
      Effect.timeoutOption(CLOSE_DEADLINE)
    );

    if (Option.isNone(done)) {
      yield* Effect.logWarning(
        "[directorate] standing down took longer than 30 seconds; the lease is given up once the last writer stops"
      );
    }

    const holder = yield* duties.holder.pipe(
      Effect.orElseSucceed(() => Option.none<Refused>())
    );

    return Option.match(holder, {
      onNone: (): Refused | Unavailable => lostLease,
      onSome: (refused) => refused,
    });
  }),
});

/**
 * Fences new commands at once and stops every actor, each after its command in flight, releasing its claim. The
 * Station waits for them at most 30 seconds.
 */
const drainLogic = createEffectLogic({
  effect: Effect.gen(function* drain() {
    const mailroom = yield* Mailroom;
    const desk = yield* StationDesk;

    yield* desk.untapping;
    yield* mailroom.fence;
    yield* mailroom.drained.pipe(Effect.timeoutOption(CLOSE_DEADLINE));
  }),
});

/**
 * A Station: the activation (the Mailroom's epoch) and the Location it serves, the lease token it holds, why it stands
 * by, the item in hand, how often the tap has subscribed since the lease was granted, and the window the last
 * subscription opened, until its first event used it. Whether it drains is its
 * state, `draining`; whether a review is home to it is the Review bureau's to say (`repo` is not kept here).
 */
const StationContextSchema = Schema.Struct({
  activation: ActivationIdSchema,
  item: Schema.Finite,
  lease: Schema.UndefinedOr(Schema.String),
  location: Schema.String,
  standing: Schema.UndefinedOr(StandingSchema),
  subscriptions: Schema.Finite,
  window: WindowSchema,
});

export const stationMachine = setupEffect({
  actions: {
    settle: ({ item }) => StationDesk.use((desk) => desk.settle(item)),
    standby: ({ message }) =>
      Effect.logInfo(`[directorate] this server stands by: ${message}`),
  },
  actors: {
    acquire: acquireLogic,
    boot: bootLogic,
    depose: deposeLogic,
    drain: drainLogic,
    events: eventsLogic,
    guard: guardLogic,
    mark: markLogic,
    route: routeLogic,
  },
  delays: {
    backoff: () => Duration.toMillis(TAP_BACKOFF),
    recheck: () => Duration.toMillis(STANDBY_RECHECK),
  },
  schemas: {
    actions: {
      settle: { params: ItemSchema },
      standby: { params: Schema.Struct({ message: Schema.String }) },
    },
    context: StationContextSchema,
    events: {
      ITEM: ItemSchema,
      SUBSCRIBED: ItemSchema,
    },
    input: Schema.Struct({
      activation: ActivationIdSchema,
      location: Schema.String,
    }),
    internalEvents: { SHUTDOWN: Schema.Struct({}) },
  },
}).createMachine({
  context: ({ input }) => ({
    activation: input.activation,
    item: 0,
    lease: undefined,
    location: input.location,
    standing: undefined,
    subscriptions: 0,
    window: undefined,
  }),
  id: "station",
  initial: "leasing",
  states: {
    active: {
      on: { SHUTDOWN: { target: "#station.draining" } },
      states: {
        boot: {
          initial: "scanning",
          states: {
            // A boot scan that failed runs again; tools are refused meanwhile, naming why.
            failed: {
              after: { recheck: { target: "scanning" } },
            },
            ready: { tags: ["ready"] },
            scanning: {
              invoke: {
                onDone: { target: "ready" },
                onError: { target: "failed" },
                src: "boot",
              },
              tags: ["busy"],
            },
          },
        },
        lease: {
          initial: "holding",
          states: {
            holding: {
              invoke: {
                input: ({ context }) => ({ lease: context.lease ?? "" }),
                onDone: { target: "#station.deposing" },
                src: "guard",
              },
            },
          },
        },
        tap: {
          initial: "subscribing",
          states: {
            backoff: {
              after: { backoff: { target: "subscribing" } },
            },
            // No replay cursor: the subscription opens first, then whatever the stream missed before it is
            // reconciled from the host's records while new events wait for it.
            subscribing: {
              initial: "opening",
              invoke: {
                onDone: { target: "backoff" },
                onError: { target: "backoff" },
                src: "events",
              },
              states: {
                handling: {
                  invoke: {
                    input: ({ context }) => ({
                      item: context.item,
                      window: context.window,
                    }),
                    onDone: ({ actions, context, event, self }, enq) => {
                      enq(actions.settle, { item: context.item, self });

                      if (event.output) {
                        enq.raise({ type: "SHUTDOWN" });
                      }

                      return {
                        context: { ...context, window: undefined },
                        target: "idle",
                      };
                    },
                    src: "route",
                  },
                  tags: ["busy"],
                },
                idle: {
                  on: {
                    ITEM: ({ context, event }) => ({
                      context: { ...context, item: event.item },
                      target: "handling",
                    }),
                  },
                },
                marking: {
                  invoke: {
                    input: ({ context }) => ({
                      activation: context.activation,
                      location: context.location,
                      resubscribed: context.subscriptions > 1,
                    }),
                    onDone: ({ actions, context, event, self }, enq) => {
                      enq(actions.settle, { item: context.item, self });

                      return {
                        context: { ...context, window: event.output },
                        target: "idle",
                      };
                    },
                    src: "mark",
                  },
                  tags: ["busy"],
                },
                opening: {
                  on: {
                    SUBSCRIBED: ({ context, event }) => ({
                      context: {
                        ...context,
                        item: event.item,
                        subscriptions: context.subscriptions + 1,
                      },
                      target: "marking",
                    }),
                  },
                  tags: ["busy"],
                },
              },
            },
          },
        },
      },
      type: "parallel",
    },
    closed: { type: "final" },
    // Fail-stop: the writers stop, the lease goes once they have, and the server stands by until its next check.
    deposing: {
      invoke: {
        onDone: ({ context, event }) => ({
          context: { ...context, lease: undefined, standing: event.output },
          target: "standby",
        }),
        onError: ({ context }) => ({
          context: { ...context, lease: undefined, standing: lostLease },
          target: "standby",
        }),
        src: "depose",
      },
      tags: ["busy"],
    },
    draining: {
      invoke: {
        onDone: { target: "closed" },
        onError: { target: "closed" },
        src: "drain",
      },
      tags: ["busy"],
    },
    leasing: {
      invoke: {
        onDone: ({ actions, context, event, self }, enq) =>
          OutcomeSchema.match(event.output, {
            Leased: (granted) => ({
              context: {
                ...context,
                lease: granted.token,
                standing: undefined,
                subscriptions: 0,
                window: undefined,
              },
              target: "active",
            }),
            Refused: (refused) => {
              enq(actions.standby, { message: refused.error.message, self });

              return {
                context: { ...context, lease: undefined, standing: refused },
                target: "standby",
              };
            },
            Unavailable: (failed) => {
              enq(actions.standby, { message: failed.error.message, self });

              return {
                context: { ...context, lease: undefined, standing: failed },
                target: "standby",
              };
            },
          }),
        src: "acquire",
      },
      tags: ["busy"],
    },
    standby: {
      after: { recheck: { target: "leasing" } },
    },
  },
});

type StationSnapshot = ReturnType<
  EffectActor<typeof stationMachine>["getSnapshot"]
>;

/**
 * Whether the Station has decided how this activation serves a tool: leased and booted, its boot scan failed, on
 * standby, or closing.
 */
const decided = (snapshot: StationSnapshot) =>
  snapshot.hasTag("ready") ||
  snapshot.matches({ active: { boot: "failed" } }) ||
  snapshot.matches("standby") ||
  snapshot.matches("draining") ||
  snapshot.matches("closed");

/** Whether it has decided whether this activation runs hooks: leased (booting or not), on standby, or closing. */
const known = (snapshot: StationSnapshot) =>
  snapshot.matches("active") ||
  snapshot.matches("standby") ||
  snapshot.matches("draining") ||
  snapshot.matches("closed");

const closing = new MailroomClosed({ key: "the Directorate" });

const starting = new StationNotReady({
  message:
    "The Directorate is still starting: it is taking its server lease and adopting this Location's reviews. Try again in a moment.",
});

const bootFailed = new StationNotReady({
  message:
    "The Directorate could not finish adopting this Location's reviews and ships; it tries again every 15 seconds. Try again shortly.",
});

/** Whether the Station still runs: a stopped one serves nothing. */
const isActive = Schema.is(Schema.Struct({ status: Schema.Literal("active") }));

/** Why a decided Station that is not ready refuses a tool: its boot scan failed, it stands by, or it closes. */
const refusal = (snapshot: StationSnapshot) => {
  if (snapshot.matches("active")) {
    return bootFailed;
  }

  const { standing } = snapshot.context;

  return snapshot.matches("standby") && standing !== undefined
    ? StandingSchema.match(standing, {
        Refused: (refused) => refused.error,
        Unavailable: (failed) => failed.error,
      })
    : closing;
};

/** The Station of the Location `location`, over this activation's Mailroom. */
const makeAt = (location: string) =>
  Effect.gen(function* make() {
    const mailroom = yield* Mailroom;
    const root = yield* Effect.scope;
    const services = yield* Effect.context<Mailroom | Claims>();
    const started = yield* Deferred.make<EffectActor<typeof stationMachine>>();

    /**
     * The Station's snapshot once `pass` holds. A Station that stopped, or an activation that takes no commands (its
     * Mailroom fenced or standing down), reads as closing.
     */
    const once = (pass: (snapshot: StationSnapshot) => boolean) =>
      Deferred.await(started).pipe(
        Effect.flatMap((actor) =>
          waitFor(actor, (snapshot) => !isActive(snapshot) || pass(snapshot))
        ),
        Effect.mapError(() => closing),
        Effect.filterOrFail(isActive, () => closing)
      );

    return {
      /**
       * Tools and commands: wait until the activation is leased and booted (a tool's deadline at most), then run;
       * refused on standby, while closing, or while a failed boot scan waits to run again.
       */
      admit: once(decided).pipe(
        Effect.timeoutOrElse({
          duration: TOOL_DEADLINE,
          orElse: () => Effect.fail(starting),
        }),
        Effect.flatMap((snapshot) =>
          snapshot.hasTag("ready")
            ? Effect.void
            : Effect.fail(refusal(snapshot))
        )
      ),
      /** Hooks: whether they run, once the lease is decided (within the hook's deadline); inert otherwise. */
      serving: once(known).pipe(
        Effect.map((snapshot) => snapshot.matches("active")),
        beforeHookDeadline("the activation's lease"),
        Effect.orElseSucceed(() => false)
      ),
      /**
       * Starts the Station in the activation's scope with the duties the composition root provides, once the slices
       * have registered. Closing the activation stops the Station first (its tap and boot scan), then fences new
       * commands, and then the Mailroom drains.
       */
      start: Effect.gen(function* start() {
        const duties = yield* StationDuties;
        const scope = yield* Scope.fork(root, "sequential");

        const desk = deskOf(
          mailroom.afterDrain,
          scope,
          location,
          mailroom.epoch
        );

        const actor = yield* createEffectActor(stationMachine, {
          input: { activation: mailroom.epoch, location },
        }).pipe(
          Effect.provideService(StationDesk, desk),
          Effect.provideService(StationDuties, duties),
          Effect.provideContext(services),
          Scope.provide(scope)
        );

        yield* mailroom.watch(() => !actor.getSnapshot().hasTag("busy"));

        const stop = Scope.close(scope, Exit.void).pipe(
          Effect.andThen(desk.untapping)
        );

        // Whichever closes first, the activation or its Mailroom, the Station (its tap and boot scan) stops before new
        // commands are fenced and any actor drains. Registered last in the activation's scope, the tap's stop runs as
        // soon as the activation starts to close, before any effect a close wakes can hand it another event.
        yield* mailroom.beforeClose(stop);
        yield* Effect.addFinalizer(() => stop);
        yield* Deferred.succeed(started, actor);
      }),
    };
  });

const make = Effect.flatMap(Effect.service(Host), (host) =>
  makeAt(locationKey(host.location))
);

/** This activation's Station, started by the composition root once the slices have registered. */
export class Station extends Context.Service<
  Station,
  Effect.Success<ReturnType<typeof makeAt>>
>()("directorate/Station") {
  /** The Station built by `station`, and the Gate every tool, command, and hook passes through, driven by it. */
  static readonly gated = <E, R>(station: Layer.Layer<Station, E, R>) =>
    Layer.effect(
      Gate,
      Effect.map(Effect.service(Station), (built) => ({
        admit: () => built.admit,
        serving: () => built.serving,
      }))
    ).pipe(Layer.provideMerge(station));

  /** The Station, and the Gate it drives. */
  static readonly layer = Station.gated(Layer.effect(Station, make));

  /** A Station for the Location keyed `location`, without a Host: for a test that drives its duties itself. */
  static readonly layerAt = (location: string) =>
    Station.gated(Layer.effect(Station, makeAt(location)));
}
