import { setupEffect } from "@xstate/effect";
import { Schema, Duration } from "effect";

import { BindingCancellationLatches } from "../cancellation-latches.ts";
import { clearLogic } from "../effect/clear.ts";
import { finishLogic } from "../effect/finish.ts";
import { linkLogic } from "../effect/link.ts";
import { markBindingLogic } from "../effect/mark.ts";
import { openLogic } from "../effect/open.ts";
import { recoverLogic } from "../effect/recover.ts";
import { reserveLogic } from "../effect/reserve.ts";
import { retireLogic } from "../effect/retire.ts";
import { validateLogic } from "../effect/validate.ts";
import {
  admitStart,
  BindingContextSchema,
  bindingIdleDelay,
  BindingInputSchema,
  bindingStates,
  BindingWorkSchema,
  ClearMarkerEventSchema,
  RequestSchema,
  servingRequest,
  StartEventSchema,
} from "../protocol.ts";
import { changingState } from "./changing.ts";
import { clearingState } from "./clearing.ts";
import { recoveringState } from "./recovering.ts";

const setup = setupEffect({
  actions: {
    release: ({ requestId }) =>
      BindingCancellationLatches.use((latches) => latches.release(requestId)),
    trip: ({ requestId }) =>
      BindingCancellationLatches.use((latches) => latches.trip(requestId)),
  },
  actors: {
    clear: clearLogic,
    finish: finishLogic,
    link: linkLogic,
    mark: markBindingLogic,
    open: openLogic,
    recover: recoverLogic,
    reserve: reserveLogic,
    retire: retireLogic,
    validate: validateLogic,
  },
  delays: { idle: () => Duration.toMillis(bindingIdleDelay) },
  schemas: {
    actions: {
      release: { params: RequestSchema },
      trip: { params: RequestSchema },
    },
    context: BindingContextSchema,
    events: {
      CLEAR_MARKER_IF: ClearMarkerEventSchema,
      START: StartEventSchema,
      YIELD: Schema.Struct({}),
      cancel: RequestSchema,
    },
    input: BindingInputSchema,
    internalEvents: { CLEAR_BATCH_DONE: Schema.Struct({}) },
  },
  states: bindingStates,
});

export type BindingSetup = typeof setup;

export const bindingMachine = setup.createMachine({
  context: ({ input }) => ({
    accepted: undefined,
    clears: [],
    session: input.session,
    work: BindingWorkSchema.cases.NoChange.make({}),
  }),
  id: "binding",
  initial: "recovering",
  on: {
    CLEAR_MARKER_IF: ({ context, event }) => ({
      context: { ...context, clears: [...context.clears, event.sealId] },
    }),
    YIELD: ({ context }) => ({
      target: context.clears.length ? ".clearing.yielding" : ".released",
    }),
    cancel: ({ actions, context, event, self }, enq) => {
      if (servingRequest(context.work) === event.requestId) {
        enq(actions.trip, { requestId: event.requestId, self });
      }
    },
  },
  states: {
    changing: changingState(setup),
    clearing: clearingState(setup),
    conflict: {
      after: { idle: { target: "released" } },
      always: ({ context }) =>
        context.clears.length ? { target: "clearing" } : undefined,
      on: {
        START: ({ context, event }) => ({
          context: admitStart(context, event),
          target: "changing",
        }),
      },
    },
    idle: {
      after: { idle: { target: "released" } },
      always: ({ context }) =>
        context.clears.length ? { target: "clearing" } : undefined,
      on: {
        START: ({ context, event }) => ({
          context: admitStart(context, event),
          target: "changing",
        }),
      },
    },
    recovering: recoveringState(setup),
    released: { type: "final" },
  },
});
