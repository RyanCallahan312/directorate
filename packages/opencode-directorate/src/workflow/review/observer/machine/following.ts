import { isOver } from "../definition.ts";
import type { ObserverSetup } from "./machine.ts";

export const followingRegion = (setup: ObserverSetup) =>
  setup.createStateConfig("following", {
    initial: "local",
    states: {
      local: {
        invoke: {
          onDone: ({ event }) =>
            isOver(event.output)
              ? { target: "#observer.ended" }
              : { target: "#observer.locating" },
          onError: { target: "#observer.ended" },
          src: "local",
        },
      },
      remote: {
        invoke: {
          input: ({ input }) => input,
          onDone: ({ event }) =>
            isOver(event.output)
              ? { target: "#observer.ended" }
              : { target: "#observer.locating" },
          onError: { target: "#observer.ended" },
          src: "remote",
        },
      },
    },
  });
