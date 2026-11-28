// The observer: one per observation of a review (`Sessions.observe`, which directorate_wait follows), a small machine
// hosted by `createEffectActor` in the observing stream's scope. It follows the review wherever its committed state is:
// the actor's snapshots while it runs here, the store while a writer in another activation (or this one's, coming up or
// stepping down) holds it, and, once no writer anywhere has held it for a grace period, its actor brought up here to
// serve the read. It never takes the writer from anyone.
//
//   opening ─▶ following.local ⇄ locating ⇄ following.remote
//      │ unheld      ▲    │ unheld          ▲ announced
//      ▼             │    ▼                 │
//   adopting ◀──grace── unheld ─────────────┘
//      │ a reported seal, or a read that failed (every following state)
//      ▼
//    ended
//
// What it follows is sent to the observation's sink on its desk; the stream reads the sink.
import { createEffectLogic, setupEffect } from "@xstate/effect";
import { Context, Duration, Schema } from "effect";
import type { Effect } from "effect";

/** Where the review's committed state is now: its actor runs here, a writer holds it elsewhere, or none does. */
const WhereSchema = Schema.Literals(["local", "remote", "unheld"]);

const isLocal = Schema.is(WhereSchema.pick(["local"]));

const isRemote = Schema.is(WhereSchema.pick(["remote"]));

/** Where the review is, and its holder's token while one holds it. */
const LocatedSchema = Schema.Struct({
  holder: Schema.UndefinedOr(Schema.String),
  where: WhereSchema,
});

/** How a stretch of following ended: the review moved on (look again), or the observation is over. */
const StretchSchema = Schema.Literals(["moved", "over"]);

const isOver = Schema.is(StretchSchema.pick(["over"]));

/**
 * How long an observer waits, once a review it follows has no writer anywhere, before bringing the review up itself: a
 * claim is free for a moment in every handover, and the activation that asked for it announces as it takes it.
 */
export const UNHELD_GRACE = Duration.seconds(1);

/**
 * What an observation's effects reach: where the review is, each way of following it (each sends what it sees to the
 * observation's sink, and ends `over` once it sent a reported seal or failed the sink), and the next change announced.
 */
const observerDesk = (
  locate: Effect.Effect<typeof LocatedSchema.Type>,
  local: Effect.Effect<typeof StretchSchema.Type>,
  remote: (
    holder: string | undefined
  ) => Effect.Effect<typeof StretchSchema.Type>,
  adopt: Effect.Effect<typeof StretchSchema.Type>,
  announced: Effect.Effect<void>,
  end: Effect.Effect<void>
) => ({ adopt, announced, end, local, locate, remote });

export class ObserverDesk extends Context.Service<
  ObserverDesk,
  ReturnType<typeof observerDesk>
>()("directorate/ObserverDesk") {}

/** An observation's desk from its parts. */
export const observerDeskOf = (...parts: Parameters<typeof observerDesk>) =>
  ObserverDesk.of(observerDesk(...parts));

const locateLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.locate),
});

const localLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.local),
});

const remoteLogic = createEffectLogic({
  effect: ({ input }) => ObserverDesk.use((desk) => desk.remote(input.holder)),
  schemas: {
    input: Schema.Struct({ holder: Schema.UndefinedOr(Schema.String) }),
  },
});

const adoptLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.adopt),
});

const announcedLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.announced),
});

/** Where a look found the review: following it there, or (`unheld`) the state an unheld review goes to. */
const followed = (
  located: typeof LocatedSchema.Type,
  unheld: "adopting" | "unheld"
) => {
  if (isLocal(located.where)) {
    return { target: "#observer.following.local" } as const;
  }

  return isRemote(located.where)
    ? ({
        context: { holder: located.holder },
        target: "#observer.following.remote",
      } as const)
    : ({ context: { holder: undefined }, target: unheld } as const);
};

/** A stretch of following ended: over, or look again. */
const stretched = (stretch: typeof StretchSchema.Type) =>
  isOver(stretch)
    ? ({ target: "#observer.ended" } as const)
    : ({ target: "#observer.locating" } as const);

export const observerMachine = setupEffect({
  actions: { end: () => ObserverDesk.use((desk) => desk.end) },
  actors: {
    adopt: adoptLogic,
    announced: announcedLogic,
    local: localLogic,
    locate: locateLogic,
    remote: remoteLogic,
  },
  delays: { grace: () => Duration.toMillis(UNHELD_GRACE) },
  schemas: {
    actions: { end: { params: Schema.Struct({}) } },
    context: Schema.Struct({ holder: Schema.UndefinedOr(Schema.String) }),
  },
}).createMachine({
  context: { holder: undefined },
  id: "observer",
  initial: "opening",
  states: {
    // Brought up here to serve the read, the review's actor is followed until it stops.
    adopting: {
      invoke: {
        onDone: ({ event }) => stretched(event.output),
        onError: { target: "ended" },
        src: "adopt",
      },
    },
    // The observation is over: its sink ends, if a reported seal or a failed read has not ended it already.
    ended: {
      entry: ({ actions, self }, enq) => {
        enq(actions.end, { self });
      },
      type: "final",
    },
    following: {
      initial: "local",
      states: {
        // The actor's snapshots while it runs here; it stopped: the review moved on.
        local: {
          invoke: {
            onDone: ({ event }) => stretched(event.output),
            onError: { target: "#observer.ended" },
            src: "local",
          },
        },
        // The store, read again on each change its holder announces and at each budget boundary, until the claim
        // moves or the actor runs here.
        remote: {
          invoke: {
            input: ({ context }) => ({ holder: context.holder }),
            onDone: ({ event }) => stretched(event.output),
            onError: { target: "#observer.ended" },
            src: "remote",
          },
        },
      },
    },
    // Looks again where the review is: a review no one holds now waits out the grace first.
    locating: {
      invoke: {
        onDone: ({ event }) => followed(event.output, "unheld"),
        onError: { target: "ended" },
        src: "locate",
      },
    },
    // The first look: a review no one holds as the observer starts is brought up here at once.
    opening: {
      invoke: {
        onDone: ({ event }) => followed(event.output, "adopting"),
        onError: { target: "ended" },
        src: "locate",
      },
    },
    // No writer anywhere: one that comes up within the grace announces itself (look again); otherwise it is brought up
    // here.
    unheld: {
      after: { grace: { target: "adopting" } },
      invoke: {
        onDone: { target: "locating" },
        onError: { target: "locating" },
        src: "announced",
      },
    },
  },
});
