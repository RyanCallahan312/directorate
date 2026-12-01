import { Match } from "effect";

import { reviewClockClass } from "../decision.ts";
import { deadlineOf } from "./context.ts";
import type { ReviewSetup } from "./machine.ts";

export const windowRegion = (setup: ReviewSetup) =>
  setup.createStateConfig("open.window", {
    initial: "classify",
    on: {
      CLOCK_SYNC: { target: ".classify" },
      WINDOW_CHANGED: { target: ".classify" },
    },
    states: {
      classify: {
        always: ({ context }) =>
          Match.value(reviewClockClass(context)).pipe(
            Match.when("normal", () => ({ target: "normal" as const })),
            Match.when("drain", () => ({ target: "drain" as const })),
            Match.when("locked", () => ({ target: "locked" as const })),
            Match.when("filingGraceElapsed", () => ({
              target: "overdue" as const,
            })),
            Match.exhaustive
          ),
      },
      drain: {
        after: {
          untilLock: ({ context }) => ({
            context: {
              ...context,
              at: deadlineOf(context.holding.seal),
            },
            target: "locked",
          }),
        },
      },
      locked: {
        after: {
          untilOverdue: ({ context }) => ({
            context: {
              ...context,
              at: context.holding.seal.window.filingStartsAt,
            },
            target: "overdue",
          }),
        },
      },
      normal: {
        after: {
          untilDrain: ({ context }) => ({
            context: {
              ...context,
              at: context.holding.seal.window.drainsAt,
            },
            target: "drain",
          }),
        },
      },
      overdue: {
        after: { watch: { reenter: true, target: "overdue" } },
        entry: ({ context }) => ({
          context: { ...context, due: { ...context.due, overdue: true } },
        }),
      },
    },
  });
