// Station: one per Location activation, the activation's own lifecycle. It takes the single-server lease before any
// writer runs (a second server stays on standby, its hooks inert and its tools refused, and takes over once the holder
// goes), then, leased, boots (adopting this Location's open reviews, running ships, and interrupted bindings), taps the
// host's session events one at a time (each heard by the ship loop, then applied to the review, before the next is
// pulled), and guards the lease (losing it stops every writer at once). Closing the activation, or the host's
// `location.shutdown`, drains it.
//
//   leasing ──granted──▶ active ( boot: scanning → ready ‖ tap: marking → subscribing ⇄ backoff ‖ lease: holding )
//      │ refused / failed                 │ lease lost                     │ location.shutdown
//      ▼                                  ▼                                ▼
//   standby ──after 15 s──▶ leasing    deposing ──▶ standby             draining ──▶ closed
//
// The lease is given up only after every writer of the activation has stopped: on deposition once the Mailroom stood
// down, and on close once its drain ended, even past the close's 30-second cap (the lease's scope forks from the
// Mailroom's `afterDrain`, never from the activation's own scope).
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
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Pull,
  Schema,
  Scope,
  Stream,
} from "effect";

import { Claims } from "./claims.ts";
import { SessionIdSchema } from "./host-id.ts";
import { locationKey } from "./host-record.ts";
import { Host } from "./host.ts";
import { Mailroom, MailroomClosed } from "./mailroom.ts";
import { Gate } from "./tool.ts";

/** How often a server on standby checks the lease again. */
export const STANDBY_RECHECK = "15 seconds";

/** How long the tap waits before subscribing again after the host's event stream ended or failed. */
export const TAP_BACKOFF = "5 seconds";

/** How many host event ids the process remembers, so an event two Locations both hear is applied once. */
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

/**
 * What Station does through the slices above it. `acquire` takes the lease in the scope it runs in (Station closes that
 * scope once the grant is lost), `lost` completes once the grant no longer holds, `holder` names the live holder in
 * another process, if any, `boot` adopts this Location's live
 * work and cleans up old seals, `gap` reconciles that work from the host's records each time the event stream (re)starts
 * and may have missed events (`resubscribed` is false the first time), `subscribe` opens the host's event stream, `hear` is the ship loop's share of one event and `apply`
 * the review's, heard in that order.
 */
export const stationDuties = (
  acquire: Effect.Effect<Leased | Refused, unknown, Scope.Scope>,
  lost: (token: string) => Effect.Effect<void>,
  boot: Effect.Effect<void>,
  gap: (resubscribed: boolean) => Effect.Effect<void>,
  subscribe: Stream.Stream<HostEvent, unknown>,
  hear: (event: HostEvent) => Effect.Effect<void>,
  apply: (event: HostEvent) => Effect.Effect<void>,
  holder: Effect.Effect<Option.Option<Refused>, unknown>
) => ({ acquire, apply, boot, gap, hear, holder, lost, subscribe });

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

/** True the first time the process hears `id`; an event two Locations hear is the first one's to apply. */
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

/**
 * What a Station's effects reach outside its context: the lease's scope, and the tap's items and their gates. The
 * lease's scope forks from `outlasting`, which closes only once every writer of the activation has stopped.
 */
const deskOf = (outlasting: Scope.Scope, location: string) => {
  let leaseScope = Option.none<Scope.Closeable>();
  let count = 0;
  /** Set as the activation starts to close: the tap pulls and handles nothing more. */
  let stopping = false;

  /** The tap's items not yet handled, by number, with the gate that lets the next one be pulled. */
  const items = new Map<
    number,
    readonly [event: HostEvent, gate: Deferred.Deferred<true>]
  >();

  let last = Option.none<Deferred.Deferred<true>>();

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
    /** Gives the lease up: its scope closes. */
    release: Effect.suspend(() => {
      const held = leaseScope;
      leaseScope = Option.none();

      return Option.match(held, {
        onNone: () => Effect.void,
        onSome: (scope) => Scope.close(scope, Exit.void),
      });
    }),
    /**
     * Handles one item: a child's parent is hinted, the ship loop hears the event, then the review applies it unless
     * another Location heard it first. True for this Location's shutdown, which only drains.
     */
    route: (item: number) =>
      Effect.gen(function* route() {
        const duties = yield* StationDuties;
        const claims = yield* Claims;
        const found = items.get(item);

        if (!found || stopping) {
          return false;
        }

        const [event] = found;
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

        yield* duties.hear(event);

        const id = decodeId(event);

        if (Option.isNone(id) || firstHearing(id.value.id)) {
          yield* duties.apply(event);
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
    /** From now on the tap pulls and handles nothing: the activation is closing. */
    stop: Effect.sync(() => {
      stopping = true;
    }),
    /** Whether the activation is closing. */
    stopping: () => stopping,
    /**
     * The host's events, one item per pull: the next is pulled from the host only once the item before it was handled,
     * so the host never runs ahead of what this activation applied.
     */
    tap: Effect.gen(function* tap() {
      const duties = yield* StationDuties;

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

      let buffered: HostEvent[] = [];
      last = Option.none();

      return Stream.unfold(undefined, () =>
        Effect.gen(function* next() {
          if (Option.isSome(last)) {
            yield* Deferred.await(last.value);
          }

          // A closing activation leaves the host's next event to whichever activation takes over.
          if (stopping) {
            return yield* Effect.never;
          }

          if (!buffered.length) {
            const chunk = yield* pull.pipe(
              Pull.catchDone(() => Effect.undefined)
            );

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

          count += 1;

          const gate = yield* Deferred.make<true>();
          items.set(count, [event, gate]);
          last = Option.some(gate);

          return [{ item: count, type: "ITEM" as const }, undefined] as const;
        })
      );
    }).pipe(Stream.unwrap),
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
    StationDuties.use((duties) => duties.lost(input.token)),
  schemas: { input: Schema.Struct({ token: Schema.String }) },
});

const bootLogic = createEffectLogic({
  effect: StationDuties.use((duties) => duties.boot).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("[directorate] boot scan failed", cause)
    )
  ),
});

const markLogic = createEffectLogic({
  effect: ({ input }) =>
    StationDuties.use((duties) => duties.gap(input.resubscribed)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "[directorate] could not reconcile after the event stream",
          cause
        )
      )
    ),
  schemas: { input: Schema.Struct({ resubscribed: Schema.Boolean }) },
});

const eventsLogic = createEffectEventStreamLogic(
  Stream.unwrap(StationDesk.use((desk) => Effect.succeed(desk.tap)))
);

const ItemSchema = Schema.Struct({ item: Schema.Finite });

const routeLogic = createEffectLogic({
  effect: ({ input }) => StationDesk.use((desk) => desk.route(input.item)),
  schemas: { input: ItemSchema },
});

/** The standing of a server that lost its lease to nobody it can name. */
const lostLease = Unavailable.make({ message: "this server lost its lease" });

/**
 * Stops every writer of this activation at once (a commit in flight finishing first), then gives the lease up, and
 * names who holds it now for the tools refused on standby.
 */
const deposeLogic = createEffectLogic({
  effect: Effect.gen(function* depose() {
    const mailroom = yield* Mailroom;
    const desk = yield* StationDesk;
    const duties = yield* StationDuties;

    yield* Effect.logWarning(
      "[directorate] this server lost its lease: every writer stops until it holds the lease again"
    );
    yield* mailroom.suspend;
    yield* desk.release;

    const holder = yield* duties.holder.pipe(
      Effect.orElseSucceed(() => Option.none<Refused>())
    );

    return Option.match(holder, {
      onNone: (): Refused | Unavailable => lostLease,
      onSome: (refused) => refused,
    });
  }),
});

/** Fences new commands at once, lets the commands in flight finish, and stops every actor, releasing its claim. */
const drainLogic = createEffectLogic({
  effect: Effect.gen(function* drain() {
    const mailroom = yield* Mailroom;

    yield* mailroom.fence;
    yield* mailroom.suspend;
  }),
});

const StationContextSchema = Schema.Struct({
  item: Schema.Finite,
  standing: Schema.UndefinedOr(StandingSchema),
  /** How often the tap has subscribed since the lease was granted. */
  subscriptions: Schema.Finite,
  token: Schema.UndefinedOr(Schema.String),
});

export const stationMachine = setupEffect({
  actions: {
    settle: ({ item }) => StationDesk.use((desk) => desk.settle(item)),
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
    actions: { settle: { params: ItemSchema } },
    context: StationContextSchema,
    events: {
      ITEM: Schema.Struct({ item: Schema.Finite }),
    },
    internalEvents: { SHUTDOWN: Schema.Struct({}) },
  },
}).createMachine({
  context: { item: 0, standing: undefined, subscriptions: 0, token: undefined },
  id: "station",
  initial: "leasing",
  states: {
    active: {
      on: { SHUTDOWN: { target: "#station.draining" } },
      states: {
        boot: {
          initial: "scanning",
          states: {
            ready: { tags: ["ready"] },
            scanning: {
              invoke: {
                onDone: { target: "ready" },
                onError: { target: "ready" },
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
                input: ({ context }) => ({ token: context.token ?? "" }),
                onDone: { target: "#station.deposing" },
                src: "guard",
              },
            },
          },
        },
        tap: {
          initial: "marking",
          states: {
            backoff: {
              after: { backoff: { target: "marking" } },
            },
            // No replay cursor: whatever the stream missed is reconciled from the host's records.
            marking: {
              invoke: {
                input: ({ context }) => ({
                  resubscribed: context.subscriptions > 0,
                }),
                onDone: ({ context }) => ({
                  context: {
                    ...context,
                    subscriptions: context.subscriptions + 1,
                  },
                  target: "subscribing",
                }),
                onError: ({ context }) => ({
                  context: {
                    ...context,
                    subscriptions: context.subscriptions + 1,
                  },
                  target: "subscribing",
                }),
                src: "mark",
              },
              tags: ["busy"],
            },
            subscribing: {
              initial: "idle",
              invoke: {
                onDone: { target: "backoff" },
                onError: { target: "backoff" },
                src: "events",
              },
              states: {
                handling: {
                  invoke: {
                    input: ({ context }) => ({ item: context.item }),
                    onDone: ({ actions, context, event, self }, enq) => {
                      enq(actions.settle, { item: context.item, self });

                      if (event.output) {
                        enq.raise({ type: "SHUTDOWN" });
                      }

                      return { target: "idle" };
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
              },
            },
          },
        },
      },
      type: "parallel",
    },
    closed: { type: "final" },
    // Fail-stop: the writers stop, the lease goes, and the server stands by until its next check.
    deposing: {
      invoke: {
        onDone: ({ context, event }) => ({
          context: { ...context, standing: event.output, token: undefined },
          target: "standby",
        }),
        onError: ({ context }) => ({
          context: { ...context, standing: lostLease, token: undefined },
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
        onDone: ({ context, event }) =>
          OutcomeSchema.match(event.output, {
            Leased: (granted) => ({
              context: {
                ...context,
                standing: undefined,
                token: granted.token,
              },
              target: "active",
            }),
            Refused: (refused) => ({
              context: { ...context, standing: refused, token: undefined },
              target: "standby",
            }),
            Unavailable: (failed) => ({
              context: { ...context, standing: failed, token: undefined },
              target: "standby",
            }),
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

/** Whether the Station has decided how this activation serves: leased and booted, on standby, or closing. */
const decided = (snapshot: StationSnapshot) =>
  snapshot.hasTag("ready") ||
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

const make = Effect.gen(function* make() {
  const host = yield* Host;
  const mailroom = yield* Mailroom;
  const root = yield* Effect.scope;
  const services = yield* Effect.context<Mailroom | Claims>();
  const started = yield* Deferred.make<EffectActor<typeof stationMachine>>();
  const desk = deskOf(mailroom.afterDrain, locationKey(host.location));

  /** The Station's snapshot once `pass` holds; a closing or stopped Station reads as closing. */
  const once = (pass: (snapshot: StationSnapshot) => boolean) =>
    Deferred.await(started).pipe(
      Effect.flatMap((actor) =>
        desk.stopping()
          ? Effect.fail(closing)
          : waitFor(actor, pass).pipe(Effect.mapError(() => closing))
      )
    );

  return {
    /** Tools and commands: wait until the activation is leased and booted, then run; refused on standby or closing. */
    admit: once(decided).pipe(
      Effect.flatMap((snapshot) => {
        if (snapshot.hasTag("ready")) {
          return Effect.void;
        }

        const { standing } = snapshot.context;

        return Effect.fail(
          snapshot.matches("standby") && standing !== undefined
            ? StandingSchema.match(standing, {
                Refused: (refused) => refused.error,
                Unavailable: (failed) => failed.error,
              })
            : closing
        );
      })
    ),
    /** Hooks: whether they run, once the lease is decided; inert on standby or closing. */
    serving: once(known).pipe(
      Effect.map((snapshot) => snapshot.matches("active")),
      Effect.orElseSucceed(() => false)
    ),
    /**
     * Starts the Station in the activation's scope with the duties the composition root provides, once the slices have
     * registered. Closing the activation stops the Station first (its tap and boot scan), then fences new commands,
     * and then the Mailroom drains.
     */
    start: Effect.gen(function* start() {
      const duties = yield* StationDuties;
      const scope = yield* Scope.fork(root, "sequential");

      const actor = yield* createEffectActor(stationMachine).pipe(
        Effect.provideService(StationDesk, desk),
        Effect.provideService(StationDuties, duties),
        Effect.provideContext(services),
        Scope.provide(scope)
      );

      yield* mailroom.watch(() => !actor.getSnapshot().hasTag("busy"));

      const stop = desk.stop.pipe(
        Effect.andThen(Scope.close(scope, Exit.void))
      );

      // Whichever closes first, the activation or its Mailroom, the Station (its tap and boot scan) stops before new
      // commands are fenced and any actor drains. Registered last in the activation's scope, the tap's stop runs as
      // soon as the activation starts to close, before any effect a close wakes can hand it another event.
      yield* mailroom.beforeClose(stop);
      yield* Effect.addFinalizer(() => desk.stop);
      yield* Deferred.succeed(started, actor);
    }),
  };
});

/** This activation's Station, started by the composition root once the slices have registered. */
export class Station extends Context.Service<
  Station,
  Effect.Success<typeof make>
>()("directorate/Station") {
  /** The Station, and the Gate every tool, command, and hook passes through, driven by it. */
  static readonly layer = Layer.effect(
    Gate,
    Effect.map(Effect.service(Station), (station) => ({
      admit: () => station.admit,
      serving: () => station.serving,
    }))
  ).pipe(Layer.provideMerge(Layer.effect(Station, make)));
}
