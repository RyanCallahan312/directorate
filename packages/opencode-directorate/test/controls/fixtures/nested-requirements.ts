import { createEffectLogic, setupEffect } from "@xstate/effect";
import { Context, Schema } from "effect";
import type { Effect } from "effect";
import { types } from "xstate";
import { standardSchemaValidator } from "xstate/validation";

import { Window } from "../../../src/workflow/review/window.ts";

const Evidence = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty()),
});

const Ready = Schema.Struct({
  source: Schema.String.check(Schema.isNonEmpty()),
  window: Schema.toType(Window),
});

export class ReadEvidence extends Context.Service<
  ReadEvidence,
  {
    readonly read: (id: string) => Effect.Effect<string>;
  }
>()("test/ReadEvidence") {}

export class NoteEvidence extends Context.Service<
  NoteEvidence,
  {
    readonly note: (id: string) => Effect.Effect<void>;
  }
>()("test/NoteEvidence") {}

const setup = setupEffect({
  actions: {
    note: ({ id }) => NoteEvidence.use((port) => port.note(id)),
  },
  actors: {
    read: createEffectLogic({
      effect: ({ input }) => ReadEvidence.use((port) => port.read(input.id)),
      schemas: { input: Evidence, output: Schema.String },
    }),
  },
  schemas: {
    actions: { note: { params: Evidence } },
    context: Schema.Struct({
      source: Schema.NullOr(Schema.String),
      window: Schema.Unknown,
    }),
    events: {
      GO: types<{ id: string; source: string; window: Window }>(),
    },
  },
  states: {
    live: {
      states: {
        idle: {},
        ready: {
          schemas: { context: Ready },
          states: {
            done: {},
            loading: { schemas: { input: Evidence } },
          },
        },
      },
    },
  },
  validator: standardSchemaValidator(),
});

const loading = setup.createStateConfig("live.ready.loading", {
  entry: ({ actions, context, input, self }, enq) => {
    enq(actions.note, { id: context.source.toUpperCase() + input.id, self });
  },
  invoke: {
    input: ({ input }) => input,
    onDone: ({ event }) => ({
      context: { source: event.output },
      target: "done",
    }),
    src: "read",
  },
});

export const extracted = setup.createMachine({
  context: { source: null, window: null },
  initial: "live",
  states: {
    live: {
      initial: "idle",
      states: {
        idle: {
          on: {
            GO: ({ event }) => ({
              context: { source: event.source, window: event.window },
              input: { id: event.id },
              target: "ready.loading",
            }),
          },
        },
        ready: {
          initial: { input: { id: "initial" }, target: "loading" },
          states: { done: {}, loading },
        },
      },
    },
  },
});
