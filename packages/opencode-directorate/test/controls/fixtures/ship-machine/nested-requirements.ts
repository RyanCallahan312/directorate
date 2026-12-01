import { createEffectLogic, setupEffect } from "@xstate/effect";
import { Context, Schema } from "effect";
import type { Effect } from "effect";
import { types } from "xstate";
import { standardSchemaValidator } from "xstate/validation";

import { ShipState } from "../../../../src/workflow/ship/state.ts";

const Evidence = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty()),
});

const Ready = Schema.Struct({
  ship: Schema.toType(ShipState),
  source: Schema.String.check(Schema.isNonEmpty()),
});

export class ReadEvidence extends Context.Service<
  ReadEvidence,
  {
    readonly read: (id: string) => Effect.Effect<string>;
  }
>()("test/ship/ReadEvidence") {}

export class NoteEvidence extends Context.Service<
  NoteEvidence,
  {
    readonly note: (id: string) => Effect.Effect<void>;
  }
>()("test/ship/NoteEvidence") {}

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
      ship: Schema.Unknown,
      source: Schema.NullOr(Schema.String),
    }),
    events: {
      GO: types<{ id: string; ship: ShipState; source: string }>(),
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
  context: { ship: null, source: null },
  initial: "live",
  states: {
    live: {
      initial: "idle",
      states: {
        idle: {
          on: {
            GO: ({ event }) => ({
              context: { ship: event.ship, source: event.source },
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
