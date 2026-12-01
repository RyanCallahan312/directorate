import { setupEffect } from "@xstate/effect";
import { Duration, Schema } from "effect";

import {
  adoptLogic,
  announcedLogic,
  isOver,
  localLogic,
  LocatedSchema,
  locateLogic,
  ObserverDesk,
  ObserverStates,
  remoteLogic,
  UNHELD_GRACE,
} from "../definition.ts";
import { followingRegion } from "./following.ts";

const setup = setupEffect({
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
    context: Schema.Struct({}),
  },
  states: ObserverStates,
});

export type ObserverSetup = typeof setup;

export const observerMachine = setup.createMachine({
  context: {},
  id: "observer",
  initial: "opening",
  states: {
    adopting: {
      invoke: {
        onDone: ({ event }) =>
          isOver(event.output) ? { target: "ended" } : { target: "locating" },
        onError: { target: "ended" },
        src: "adopt",
      },
    },
    ended: {
      entry: ({ actions, self }, enq) => {
        enq(actions.end, { self });
      },
      id: "observer.ended" satisfies "observer.ended",
      type: "final",
    },
    following: followingRegion(setup),
    locating: {
      id: "observer.locating" satisfies "observer.locating",
      invoke: {
        onDone: ({ event: { output } }) => {
          if (LocatedSchema.guards.Local(output)) {
            return { target: "following.local" };
          }

          return LocatedSchema.guards.Remote(output)
            ? { input: { holder: output.holder }, target: "following.remote" }
            : { target: "unheld" };
        },
        onError: { target: "ended" },
        src: "locate",
      },
    },
    opening: {
      invoke: {
        onDone: ({ event: { output } }) => {
          if (LocatedSchema.guards.Local(output)) {
            return { target: "following.local" };
          }

          return LocatedSchema.guards.Remote(output)
            ? { input: { holder: output.holder }, target: "following.remote" }
            : { target: "adopting" };
        },
        onError: { target: "ended" },
        src: "locate",
      },
    },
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
