import { setupEffect } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Schema } from "effect";

import { PumpDesk } from "#platform/mailroom/pump/desk.ts";
import { pumpEffects } from "#platform/mailroom/pump/effects.ts";
import { claiming } from "#platform/mailroom/pump/machine/claiming.ts";
import { hydrating } from "#platform/mailroom/pump/machine/hydrating.ts";
import { live } from "#platform/mailroom/pump/machine/live.ts";
import { stopping } from "#platform/mailroom/pump/machine/stopping.ts";
import {
  Settlement,
  Close,
  IdSchema,
  KindSchema,
  PumpContextSchema,
  PumpStates,
  queues,
  Queued,
  SettleSchema,
  withoutQueued,
} from "#platform/mailroom/pump/protocol.ts";
import { RequestIdSchema } from "#platform/mailroom/reply-channel.ts";

const setup = setupEffect({
  actions: {
    cancel: ({ id }) => PumpDesk.use((desk) => desk.cancel(id)),
    settle: ({ ids, outcome }) =>
      PumpDesk.use((desk) => desk.settle(ids, outcome)),
  },
  actors: pumpEffects,
  schemas: {
    actions: {
      cancel: { params: IdSchema },
      settle: { params: SettleSchema },
    },
    context: PumpContextSchema,
    events: {
      CANCEL: IdSchema,
      CLOSE: Schema.Struct({}),
      END: Schema.Struct({}),
      ENVELOPE: Schema.Struct({ id: RequestIdSchema, kind: KindSchema }),
    },
  },
  states: PumpStates,
});

export type PumpSetup = typeof setup;

export const pumpMachine = setup.createMachine({
  context: {
    cancelled: undefined,
    offers: 0,
    queue: [],
  },
  id: "pump",
  initial: "claiming",
  on: {
    CANCEL: ({ actions, context, event, self }, enq) => {
      if (!queues(context, event.id)) {
        return noTransition;
      }

      enq(actions.settle, {
        ids: [event.id],
        outcome: Settlement.Cancelled,
        self,
      });

      return { context: withoutQueued(context, event.id) };
    },
    CLOSE: ({ context }) => ({
      context: {
        ...context,
        queue: [...context.queue, Close.make({})],
      },
    }),
    END: ({ context }) => ({
      context: { ...context, queue: [Close.make({}), ...context.queue] },
    }),
    ENVELOPE: ({ context, event }) => ({
      context: {
        ...context,
        queue: [
          ...context.queue,
          Queued.make({ id: event.id, kind: event.kind }),
        ],
      },
    }),
  },
  states: {
    claiming: claiming(setup),
    hydrating: hydrating(setup),
    live: live(setup),
    stopped: { type: "final" },
    stopping: stopping(setup),
  },
});

export type PumpActor = EffectActor<typeof pumpMachine>;

export type PumpEvent = Parameters<PumpActor["send"]>[0];

const noTransition = undefined;
