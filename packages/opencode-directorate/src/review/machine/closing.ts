import { Duration } from "effect";

import {
  applyCommitted,
  recordLaunch,
  reported,
  tookOrigin,
  unserved,
} from "#review/machine/context.ts";
import type { ReviewSetup } from "#review/machine/machine.ts";
import {
  AbandonRequestSchema,
  ClosingTurnSchema,
  ReportRequestSchema,
} from "#review/protocol.ts";

export const REPORTED_LINGER = Duration.seconds(60);
export const REPORTED_LAUNCH_LINGER = Duration.minutes(10);

export const closingRegion = (setup: ReviewSetup) =>
  setup.createStateConfig("closing", {
    entry: ({ actions, context, self }, enq) => {
      if (context.asking.length) {
        enq(actions.line, { ...unserved(context.asking), self });
      }

      return { context: { asking: [] } };
    },
    initial: {
      input: ClosingTurnSchema.cases.Epilogue.make({}),
      target: "finishing",
    },
    on: {
      GET_SETTINGS_LINE: ({ actions, event, self }, enq) => {
        enq(actions.line, { ...unserved([event.requestId]), self });
      },
    },
    states: {
      finishing: {
        invoke: {
          input: ({ context, input }) => ({
            seal: context.holding.seal,
            turn: input,
          }),
          onDone: ({ context, event }) => {
            const next =
              event.output === undefined
                ? context
                : applyCommitted(context, event.output);

            return {
              context: next,
              target: reported(next) ? "idle" : "#review.open",
            };
          },
          onError: { target: "idle" },
          src: "finish",
        },
        tags: ["busy"],
      },
      idle: {
        after: { linger: { target: "#review.sealed" } },
        on: {
          ABANDON: ({ context, event }) => ({
            context: { accepted: event.requestId },
            input: ClosingTurnSchema.cases.File.make({
              filing: AbandonRequestSchema.make(event),
              id: context.id,
            }),
            target: "finishing",
          }),
          LAUNCH: ({ context, event }) => ({
            context: recordLaunch(context, event),
            reenter: true,
            target: "idle",
          }),
          REPORT: ({ context, event }) => ({
            context: { accepted: event.requestId },
            input: ClosingTurnSchema.cases.File.make({
              filing: ReportRequestSchema.make(event),
              id: context.id,
            }),
            target: "finishing",
          }),
          STORE_CHANGED: ({ context }) => ({
            input: ClosingTurnSchema.cases.Restore.make({ id: context.id }),
            target: "finishing",
          }),
          TAKE_ORIGIN: ({ context, event }) => ({
            context: tookOrigin(context, event),
            reenter: true,
            target: "idle",
          }),
          TRANSACT: ({ context, event }) => ({
            context: { accepted: event.requestId },
            input: ClosingTurnSchema.cases.Transact.make({
              id: context.id,
              requestId: event.requestId,
            }),
            target: "finishing",
          }),
        },
      },
    },
  });
