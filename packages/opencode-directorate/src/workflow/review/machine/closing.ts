import { Duration } from "effect";

import {
  AutoReportRequestSchema,
  RefreshRequestSchema,
  ReportRequestSchema,
} from "../protocol.ts";
import {
  admitFiling,
  admitRefresh,
  applyCommitted,
  reported,
  tookOrigin,
  unserved,
} from "./context.ts";
import type { ReviewSetup } from "./machine.ts";

export const REPORTED_LINGER = Duration.seconds(60);

export const REPORTED_LAUNCH_LINGER = Duration.minutes(10);

export const closingRegion = (setup: ReviewSetup) =>
  setup.createStateConfig("closing", {
    entry: ({ actions, context, self }, enq) => {
      const pendingSettingsRequests = context.asking;

      if (pendingSettingsRequests.length) {
        enq(actions.line, { ...unserved(pendingSettingsRequests), self });
      }

      return { context: { ...context, asking: [] } };
    },
    initial: "finishing",
    on: {
      GET_SETTINGS_LINE: ({ actions, event, self }, enq) => {
        enq(actions.line, { ...unserved([event.requestId]), self });
      },
    },
    states: {
      filing: {
        invoke: {
          input: ({ context, input }) => ({
            filing: input.filing,
            id: context.id,
          }),
          onDone: ({ context, event }) => ({
            context: applyCommitted(context, event.output),
            target: "idle",
          }),
          onError: { target: "idle" },
          src: "file",
        },
        tags: ["busy"],
      },
      finishing: {
        invoke: {
          input: ({ context }) => ({
            id: context.id,
            seal: context.holding.seal,
          }),
          onDone: { target: "idle" },
          onError: { target: "idle" },
          src: "epilogue",
        },
        tags: ["busy"],
      },
      idle: {
        after: { linger: { target: "#review.sealed" } },
        on: {
          AUTO_REPORT: ({ context, event }) => ({
            ...admitFiling(
              context,
              AutoReportRequestSchema.make({
                abandonedBy: event.abandonedBy,
                reason: event.reason,
                requestId: event.requestId,
              })
            ),
            target: "filing",
          }),
          REFRESH: ({ event }) => ({
            ...admitRefresh(
              RefreshRequestSchema.make({
                call: event.call,
                requestId: event.requestId,
              })
            ),
            target: "refreshing",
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
          TAKE_ORIGIN: ({ context, event }) => ({
            context: tookOrigin(context, event),
            reenter: true,
            target: "idle",
          }),
          TRANSACT: ({ event }) => ({
            context: { accepted: event.requestId },
            input: { requestId: event.requestId },
            target: "transacting",
          }),
        },
      },
      refreshing: {
        invoke: {
          input: ({ context, input }) => ({
            id: context.id,
            refresh: input.refresh,
          }),
          onDone: ({ context, event }) => ({
            context: applyCommitted(context, event.output),
            target: "idle",
          }),
          onError: { target: "idle" },
          src: "refresh",
        },
        tags: ["busy"],
      },
      restoring: {
        invoke: {
          input: ({ context }) => ({ id: context.id }),
          onDone: ({ context, event }) => {
            const next = applyCommitted(context, event.output);

            return {
              context: next,
              target: reported(next) ? "idle" : "#review.open",
            };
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
          onDone: ({ context, event }) => ({
            context: applyCommitted(context, event.output),
            target: "idle",
          }),
          onError: { target: "idle" },
          src: "transact",
        },
        tags: ["busy"],
      },
    },
  });
