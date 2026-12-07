import { setupEffect, waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Duration, Effect, Schema } from "effect";
import type { SnapshotFrom } from "xstate";

import {
  BindingCancellationLatches,
  clearLogic,
  finishLogic,
  markBindingLogic,
  openLogic,
  retireLogic,
  validateLogic,
} from "#review/binding/effects.ts";
import {
  admitStart,
  BindingContextSchema,
  bindingIdleDelay,
  BindingInputSchema,
  bindingStates,
  BindingWorkSchema,
  ClearMarkerEventSchema,
  RequestSchema,
  StartEventSchema,
} from "#review/binding/protocol.ts";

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
    mark: markBindingLogic,
    open: openLogic,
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
      cancel: RequestSchema,
    },
    input: BindingInputSchema,
  },
  states: bindingStates,
});

export const bindingMachine = setup.createMachine({
  context: ({ input }) => ({
    accepted: undefined,
    clears: [],
    session: input.session,
    work: BindingWorkSchema.cases.NoChange.make({}),
  }),
  id: "binding",
  initial: "idle",
  on: {
    CLEAR_MARKER_IF: ({ context, event }) => ({
      context: { ...context, clears: [...context.clears, event.sealId] },
    }),
    cancel: ({ actions, context, event, self }, enq) => {
      if (
        BindingWorkSchema.guards.AwaitingCommit(context.work) &&
        context.work.requestId === event.requestId
      ) {
        enq(actions.trip, { requestId: event.requestId, self });
      }
    },
  },
  states: {
    changing: {
      exit: ({ actions, context, self }, enq) => {
        if (context.accepted !== undefined) {
          enq(actions.release, { requestId: context.accepted, self });
        }

        return { context: { work: BindingWorkSchema.cases.NoChange.make({}) } };
      },
      initial: "validate",
      states: {
        finish: {
          invoke: {
            input: ({ context }) => ({
              ...context.work,
              session: context.session,
            }),
            onDone: { target: "#binding.idle" },
            onError: { target: "#binding.idle" },
            src: "finish",
          },
        },
        mark: {
          invoke: {
            input: ({ context }) => ({
              ...context.work,
              session: context.session,
            }),
            onDone: { target: "finish" },
            onError: { target: "finish" },
            src: "mark",
          },
        },
        open: {
          invoke: {
            input: ({ context, input: plan }) => ({
              ...context.work,
              plan,
              session: context.session,
            }),
            onDone: ({ event }) => ({
              context: { work: event.output },
              target: "retirePrior",
            }),
            onError: { target: "#binding.idle" },
            src: "open",
          },
        },
        retirePrior: {
          invoke: {
            input: ({ context }) => ({
              ...context.work,
              session: context.session,
            }),
            onDone: { target: "mark" },
            onError: { target: "mark" },
            src: "retire",
          },
        },
        validate: {
          invoke: {
            input: ({ context }) => ({
              ...context.work,
              session: context.session,
            }),
            onDone: ({ event }) => ({ input: event.output, target: "open" }),
            onError: { target: "#binding.idle" },
            src: "validate",
          },
        },
      },
      tags: ["busy"],
    },
    clearing: {
      invoke: {
        input: ({ context }) => ({
          clears: context.clears,
          session: context.session,
        }),
        onDone: ({ context, event }) => ({
          context: { clears: context.clears.slice(event.output) },
          target: "idle",
        }),
        onError: ({ context }) => ({
          context: { clears: context.clears.slice(1) },
          target: "idle",
        }),
        src: "clear",
      },
      tags: ["busy"],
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
    released: { type: "final" },
  },
});

const active = Schema.is(Schema.Struct({ status: Schema.Literal("active") }));

const bindingQuiet = (snapshot: SnapshotFrom<typeof bindingMachine>) =>
  !snapshot.hasTag("busy");

const accepted = (snapshot: SnapshotFrom<typeof bindingMachine>) =>
  snapshot.context.accepted;

export const writerReaders = {
  acceptedNow: (actor: EffectActor<typeof bindingMachine>) =>
    accepted(actor.getSnapshot()),
  idle: (actor: EffectActor<typeof bindingMachine>) =>
    waitFor(actor, bindingQuiet).pipe(
      Effect.catchTag("ActorStoppedError", () => Effect.void),
      Effect.asVoid
    ),
  quiet: (actor: EffectActor<typeof bindingMachine>) =>
    bindingQuiet(actor.getSnapshot()),
  receipt: <E>(
    received: Effect.Effect<SnapshotFrom<typeof bindingMachine>, E>
  ) =>
    received.pipe(
      Effect.map((snapshot) => ({
        accepted: accepted(snapshot),
        busy: !bindingQuiet(snapshot),
      }))
    ),
  running: (actor: EffectActor<typeof bindingMachine>) =>
    active(actor.getSnapshot()),
};
