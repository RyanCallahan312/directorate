import { setupEffect } from "@xstate/effect";
import { Duration, Schema } from "effect";

import {
  adoptLogic,
  announcedLogic,
  followed,
  localLogic,
  locateLogic,
  ObserverDesk,
  remoteLogic,
  stretched,
  UNHELD_GRACE,
} from "../definition.ts";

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
