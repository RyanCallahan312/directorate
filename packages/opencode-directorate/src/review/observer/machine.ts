import { createEffectLogic, setupEffect } from "@xstate/effect";
import { Context, Schema } from "effect";
import type { Effect } from "effect";

export const LocatedSchema = Schema.TaggedUnion({
  Done: {},
  Local: {},
  Remote: {},
});

const FollowResultSchema = Schema.Literals(["done", "moved"]);
const isDone = Schema.is(FollowResultSchema.pick(["done"]));

const observerDesk = (
  locate: Effect.Effect<typeof LocatedSchema.Type>,
  local: Effect.Effect<typeof FollowResultSchema.Type>,
  remote: Effect.Effect<typeof FollowResultSchema.Type>,
  end: Effect.Effect<void>
) => ({ end, local, locate, remote });

export class ObserverDesk extends Context.Service<
  ObserverDesk,
  ReturnType<typeof observerDesk>
>()("directorate/ObserverDesk") {}

const locateLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.locate),
  schemas: { output: LocatedSchema },
});

const localLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.local),
  schemas: { output: FollowResultSchema },
});

const remoteLogic = createEffectLogic({
  effect: ObserverDesk.use((desk) => desk.remote),
  schemas: { output: FollowResultSchema },
});

const setup = setupEffect({
  actions: { end: () => ObserverDesk.use((desk) => desk.end) },
  actors: { local: localLogic, locate: locateLogic, remote: remoteLogic },
  schemas: {
    actions: { end: { params: Schema.Struct({}) } },
    context: Schema.Struct({}),
  },
  states: {
    ended: { id: "observer.ended", schemas: {} },
    following: { states: { local: {}, remote: {} } },
    locating: { id: "observer.locating", schemas: {} },
  },
});

export const observerMachine = setup.createMachine({
  context: {},
  id: "observer",
  initial: "locating",
  states: {
    ended: {
      entry: ({ actions, self }, enq) => {
        enq(actions.end, { self });
      },
      type: "final",
    },
    following: {
      initial: "local",
      states: {
        local: {
          invoke: {
            onDone: ({ event }) =>
              isDone(event.output)
                ? { target: "#observer.ended" }
                : { target: "#observer.locating" },
            onError: { target: "#observer.ended" },
            src: "local",
          },
        },
        remote: {
          invoke: {
            onDone: ({ event }) =>
              isDone(event.output)
                ? { target: "#observer.ended" }
                : { target: "#observer.locating" },
            onError: { target: "#observer.ended" },
            src: "remote",
          },
        },
      },
    },
    locating: {
      invoke: {
        onDone: ({ event }) =>
          LocatedSchema.match(event.output, {
            Done: () => ({ target: "ended" as const }),
            Local: () => ({ target: "following.local" as const }),
            Remote: () => ({ target: "following.remote" as const }),
          }),
        onError: { target: "ended" },
        src: "locate",
      },
    },
  },
});
