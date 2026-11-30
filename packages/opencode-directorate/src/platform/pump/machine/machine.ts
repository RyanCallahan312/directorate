import { setupEffect } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Schema } from "effect";

import { ClaimKeySchema } from "../../claims.ts";
import { RequestIdSchema } from "../../reply-channel.ts";
import { PumpDesk } from "../desk.ts";
import { answerLogic } from "../effect/answer.ts";
import { attemptLogic } from "../effect/attempt.ts";
import { flushLogic } from "../effect/flush.ts";
import { checkFreshness } from "../effect/fresh.ts";
import { hydrateLogic } from "../effect/hydrate.ts";
import { idleLogic } from "../effect/idle.ts";
import { offerLogic } from "../effect/offer.ts";
import { stopLogic } from "../effect/stop.ts";
import { waitLogic } from "../effect/wait.ts";
import {
  Settlement,
  Close,
  IdSchema,
  KindSchema,
  PumpContextSchema,
  PumpStates,
  Queued,
  SettleSchema,
  StepDown,
} from "../protocol.ts";
import { claiming } from "./claiming.ts";
import { hydrating } from "./hydrating.ts";
import { live } from "./live.ts";
import { queues, withoutQueued } from "./queue.ts";
import { stopping } from "./stopping.ts";
import { yielding } from "./yielding.ts";

const setup = setupEffect({
  actions: {
    cancel: ({ id }) => PumpDesk.use((desk) => desk.cancel(id)),
    settle: ({ ids, outcome }) =>
      PumpDesk.use((desk) => desk.settle(ids, outcome)),
  },
  actors: {
    answer: answerLogic,
    attempt: attemptLogic,
    flush: flushLogic,
    fresh: checkFreshness,
    hydrate: hydrateLogic,
    idle: idleLogic,
    offer: offerLogic,
    stop: stopLogic,
    wait: waitLogic,
  },
  schemas: {
    actions: {
      cancel: { params: IdSchema },
      settle: { params: SettleSchema },
    },
    context: PumpContextSchema,
    events: {
      CANCEL: IdSchema,
      CLOSE: Schema.Struct({ flush: Schema.Boolean }),
      END: Schema.Struct({}),
      ENVELOPE: Schema.Struct({ id: RequestIdSchema, kind: KindSchema }),
      STEP_DOWN: Schema.Struct({}),
    },
    input: Schema.Struct({ claim: ClaimKeySchema, holder: Schema.String }),
  },
  states: PumpStates,
});

export type PumpSetup = typeof setup;

export const pumpMachine = setup.createMachine({
  context: ({ input }) => ({
    cancelled: false,
    claim: input.claim,
    ended: false,
    holder: input.holder,
    offers: 0,
    queue: [],
    tries: 0,
  }),
  id: "pump",
  initial: "claiming",
  // Until it is live, and while it serves, everything waits in the FIFO in the order it came: an entry, a handover, a
  // close. A caller that gives up takes its entry out of the queue; an actor that ends is noted, and stops the Pump.
  on: {
    CANCEL: ({ actions, context, event, self }, enq) => {
      if (!queues(context, event.id)) {
        return;
      }

      enq(actions.settle, {
        ids: [event.id],
        outcome: Settlement.Cancelled,
        self,
      });

      return { context: withoutQueued(context, event.id) };
    },
    CLOSE: ({ context, event }) => ({
      context: {
        ...context,
        queue: [...context.queue, Close.make({ flush: event.flush })],
      },
    }),
    END: ({ context }) => ({ context: { ...context, ended: true } }),
    ENVELOPE: ({ context, event }) => ({
      context: {
        ...context,
        queue: [
          ...context.queue,
          Queued.make({ id: event.id, kind: event.kind }),
        ],
      },
    }),
    STEP_DOWN: ({ context }) => ({
      context: { ...context, queue: [...context.queue, StepDown.make({})] },
    }),
  },
  states: {
    claiming: claiming(setup),
    hydrating: hydrating(setup),
    live: live(setup),
    stopped: { type: "final" },
    stopping: stopping(setup),
    yielding: yielding(setup),
  },
});

export type PumpActor = EffectActor<typeof pumpMachine>;

export type PumpEvent = Parameters<PumpActor["send"]>[0];
