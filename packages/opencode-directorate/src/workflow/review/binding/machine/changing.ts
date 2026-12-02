import { Struct } from "effect";

import {
  BindingWorkSchema,
  retiring,
  servingRequest,
  resetBindingChange,
} from "../protocol.ts";
import type { BindingSetup } from "./machine.ts";

const BeforeMarkerReceipt = BindingWorkSchema.cases.BeforeMarker.mapFields(
  Struct.omit(["commit"])
);

const AfterMarkerReceipt = BindingWorkSchema.cases.AfterMarker.mapFields(
  Struct.omit(["commit"])
);

export const changingState = (setup: BindingSetup) =>
  setup.createStateConfig("changing", {
    initial: "validate",
    states: {
      finish: {
        invoke: {
          input: ({ context }) => ({
            commit: context.work.commit,
            marked: context.work.marked,
            session: context.session,
          }),
          onDone: ({ actions, context, self }, enq) => {
            const requestId = servingRequest(context.work);

            if (requestId) {
              enq(actions.release, { requestId, self });
            }

            return {
              context: resetBindingChange(context),
              target: "#binding.idle",
            };
          },
          onError: ({ actions, context, self }, enq) => {
            const requestId = servingRequest(context.work);

            if (requestId) {
              enq(actions.release, { requestId, self });
            }

            return {
              context: resetBindingChange(context),
              target: "#binding.idle",
            };
          },
          src: "finish",
        },
      },
      link: {
        invoke: {
          input: ({ context }) => ({
            commit: context.work.commit,
            session: context.session,
          }),
          onDone: { target: "finish" },
          onError: { target: "finish" },
          src: "link",
        },
      },
      mark: {
        invoke: {
          input: ({ context }) => ({
            commit: context.work.commit,
            session: context.session,
          }),
          onDone: ({ context, event }) => ({
            context: {
              ...context,
              work: {
                ...AfterMarkerReceipt.make({ marked: event.output }),
                commit: context.work.commit,
              },
            },
            target: "link",
          }),
          onError: ({ context }) => ({
            context: {
              ...context,
              work: {
                ...AfterMarkerReceipt.make({ marked: false }),
                commit: context.work.commit,
              },
            },
            target: "link",
          }),
          src: "mark",
        },
      },
      openOrTake: {
        invoke: {
          input: ({ context, input }) => ({
            ...input,
            requestId: context.work.requestId,
            session: context.session,
            start: context.work.start,
          }),
          onDone: ({ context, event }) => ({
            context: {
              ...context,
              work: {
                ...BeforeMarkerReceipt.make({}),
                commit: event.output,
              },
            },
            target: "retirePrior",
          }),
          onError: ({ actions, context, self }, enq) => {
            const requestId = servingRequest(context.work);

            if (requestId) {
              enq(actions.release, { requestId, self });
            }

            return {
              context: resetBindingChange(context),
              target: "#binding.idle",
            };
          },
          src: "open",
        },
      },
      reserve: {
        invoke: {
          input: ({ context, input: plan }) => ({
            plan,
            requestId: context.work.requestId,
            session: context.session,
            start: context.work.start,
          }),
          onDone: ({ event }) => ({
            input: event.output,
            target: "openOrTake",
          }),
          onError: ({ actions, context, self }, enq) => {
            const requestId = servingRequest(context.work);

            if (requestId) {
              enq(actions.release, { requestId, self });
            }

            return {
              context: resetBindingChange(context),
              target: "#binding.idle",
            };
          },
          src: "reserve",
        },
      },
      retirePrior: {
        invoke: {
          input: ({ context }) =>
            retiring(context.session, context.work.commit),
          onDone: { target: "mark" },
          onError: ({ actions, context, self }, enq) => {
            const requestId = servingRequest(context.work);

            if (requestId) {
              enq(actions.release, { requestId, self });
            }

            return {
              context: resetBindingChange(context),
              target: "#binding.idle",
            };
          },
          src: "retire",
        },
      },
      validate: {
        invoke: {
          input: ({ context }) => ({
            requestId: context.work.requestId,
            session: context.session,
            start: context.work.start,
          }),
          onDone: ({ event }) => ({ input: event.output, target: "reserve" }),
          onError: ({ actions, context, self }, enq) => {
            const requestId = servingRequest(context.work);

            if (requestId) {
              enq(actions.release, { requestId, self });
            }

            return {
              context: resetBindingChange(context),
              target: "#binding.idle",
            };
          },
          src: "validate",
        },
      },
    },
    tags: ["busy"],
  });
