import { Function } from "effect";

import {
  nextReviewMaintenance,
  PendingReviewWork,
  reviewClockClass,
} from "../decision.ts";
import {
  AutoReportRequestSchema,
  RefreshRequestSchema,
  ReportRequestSchema,
  ReviewRecoveryTurnSchema,
} from "../protocol.ts";
import {
  OVERDUE_FILING,
  admitFiling,
  admitRefresh,
  applyCommitted,
  matchesForeignTurn,
  reported,
  windowMoved,
} from "./context.ts";
import type { ReviewSetup } from "./machine.ts";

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
      freshening: {
        invoke: {
          input: ({ context }) => ({
            id: context.id,
            version: context.holding.version,
          }),
          onDone: ({ context, event }, enq) => {
            const { at, changed } = event.output;

            const jumped =
              reviewClockClass({ ...context, at }) !==
              reviewClockClass(context);

            if (jumped) {
              enq.raise({ type: "CLOCK_SYNC" });
            }

            return {
              context: jumped ? { ...context, at } : context,
              target: changed ? "restoring" : "idle",
            };
          },
          onError: { target: "idle" },
          src: "fresh",
        },
        tags: ["busy"],
      },
      idle: {
        always: ({ context }) => {
          const {
            due,
            holding: { seal },
          } = context;

          return PendingReviewWork.match(nextReviewMaintenance(due, seal), {
            ClearReconcileDebt: () => ({
              context: { due: { ...due, reconcile: false } },
            }),
            FileAtDeadline: () => ({
              ...admitFiling(
                { ...context, due: { ...due, overdue: false } },
                OVERDUE_FILING
              ),
              target: "filing" as const,
            }),
            NothingOwed: Function.constUndefined,
            ProbeLiaison: () => ({
              context: { due: { ...due, vigil: false } },
              target: "probing" as const,
            }),
            ReadFreshness: () => ({
              context: { due: { ...due, fresh: false } },
              target: "freshening" as const,
            }),
            SettleDispatches: () => {
              const pending = { ...due, reconcile: false };

              if (context.id === seal.id) {
                return {
                  context: { due: pending },
                  target: "reconciling" as const,
                };
              }

              const turn = ReviewRecoveryTurnSchema.make(
                context.foreignTurn + 1
              );

              return {
                context: { due: pending, foreignTurn: turn },
                input: {
                  holder: context.holder,
                  id: context.id,
                  seal,
                  turn,
                  version: context.holding.version,
                },
                target: "reconcilingForeign" as const,
              };
            },
          });
        },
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
          TRANSACT: ({ event }) => ({
            context: { accepted: event.requestId },
            input: { requestId: event.requestId },
            target: "transacting",
          }),
        },
      },
      probing: {
        invoke: {
          input: ({ context }) => ({
            id: context.id,
            seal: context.holding.seal,
          }),
          onDone: ({ event }) => ({
            target: event.output ? "waking" : "idle",
          }),
          onError: { target: "idle" },
          src: "probe",
        },
        tags: ["busy"],
      },
      reconciling: {
        invoke: {
          input: ({ context }) => ({
            id: context.id,
            seal: context.holding.seal,
          }),
          onDone: ({ context, event }) => {
            const next = applyCommitted(context, event.output);

            return {
              context: next,
              target: reported(next) ? "#review.closing" : "idle",
            };
          },
          onError: { target: "idle" },
          src: "reconcile",
        },
        tags: ["busy"],
      },
      reconcilingForeign: {
        entry: ({ actions, input, self }, enq) => {
          enq(actions.recoverForeign, { ...input, self });
        },
        invoke: {
          input: ({ input }) => input.turn,
          src: "foreignRecoveryLifetime",
        },
        on: {
          RECOVERED_FOREIGN: ({ context, event, input }) => {
            if (!matchesForeignTurn(input, event)) {
              return;
            }

            if (event.result === undefined) {
              return { target: "idle" };
            }

            const next = applyCommitted(context, event.result);

            return {
              context: next,
              target: reported(next) ? "#review.closing" : "idle",
            };
          },
        },
        tags: ["busy"],
      },
      refreshing: {
        invoke: {
          input: ({ context, input }) => ({
            id: context.id,
            refresh: input.refresh,
          }),
          onDone: ({ context, event }, enq) => {
            if (windowMoved(context, event.output)) {
              enq.raise({ type: "WINDOW_CHANGED" });
            }

            return {
              context: applyCommitted(context, event.output),
              target: "idle",
            };
          },
          onError: { target: "idle" },
          src: "refresh",
        },
        tags: ["busy"],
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

            if (reported(next)) {
              return { context: next, target: "#review.closing" };
            }

            if (windowMoved(context, event.output)) {
              enq.raise({ type: "WINDOW_CHANGED" });
            }

            return { context: next, target: "idle" };
          },
          onError: { target: "idle" },
          src: "transact",
        },
        tags: ["busy"],
      },
      waking: {
        invoke: {
          input: ({ context }) => ({
            id: context.id,
            seal: context.holding.seal,
          }),
          onDone: ({ context, event }) => ({
            context: applyCommitted(context, event.output),
            target: "idle",
          }),
          onError: { target: "idle" },
          src: "wake",
        },
        tags: ["busy"],
      },
    },
  });
