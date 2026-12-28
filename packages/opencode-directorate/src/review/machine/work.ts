import {
  admitFiling,
  applyCommitted,
  reported,
} from "#review/machine/context.ts";
import type { ReviewSetup } from "#review/machine/machine.ts";
import { AbandonRequestSchema, ReportRequestSchema } from "#review/protocol.ts";

export const workRegion = (setup: ReviewSetup) =>
  setup.createStateConfig("open.work", {
    initial: "idle",
    states: {
      filing: {
        invoke: {
          input: ({ context, input }) => ({
            filing: input.filing,
            id: context.id,
          }),
          onDone: ({ context, event }) => {
            const next = applyCommitted(context, event.output);

            return {
              context: next,
              target: reported(next) ? "#review.closing" : "idle",
            };
          },
          onError: { target: "idle" },
          src: "file",
        },
        tags: ["busy"],
      },
      idle: {
        on: {
          ABANDON: ({ context, event }) => ({
            ...admitFiling(
              context,
              AbandonRequestSchema.make({
                abandonedBy: event.abandonedBy,
                requestId: event.requestId,
              })
            ),
            target: "filing",
          }),
          REPORT: ({ context, event }) => ({
            ...admitFiling(
              context,
              ReportRequestSchema.make({
                call: event.call,
                prose: event.prose,
                requestId: event.requestId,
              })
            ),
            target: "filing",
          }),
          STORE_CHANGED: { target: "restoring" },
          TRANSACT: ({ event }) => ({
            context: { accepted: event.requestId },
            input: { requestId: event.requestId },
            target: "transacting",
          }),
        },
      },
      restoring: {
        invoke: {
          input: ({ context }) => ({ id: context.id }),
          onDone: ({ context, event }, enq) => {
            const next = applyCommitted(context, event.output);

            if (reported(next)) {
              return { context: next, target: "#review.closing" };
            }

            enq.raise({ type: "WINDOW_CHANGED" });

            return { context: next, target: "idle" };
          },
          onError: { target: "idle" },
          src: "restore",
        },
        tags: ["busy"],
      },
      transacting: {
        invoke: {
          input: ({ context, input }) => ({
            id: context.id,
            requestId: input.requestId,
          }),
          onDone: ({ context, event }, enq) => {
            const next = applyCommitted(context, event.output);

            if (
              context.holding.seal.planning &&
              !next.holding.seal.planning &&
              !reported(next)
            ) {
              enq.raise({ type: "WINDOW_CHANGED" });
            }

            return {
              context: next,
              target: reported(next) ? "#review.closing" : "idle",
            };
          },
          onError: { target: "idle" },
          src: "transact",
        },
        tags: ["busy"],
      },
    },
  });
