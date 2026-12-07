import { DateTime, Match } from "effect";

import { deadlineOf } from "#review/machine/context.ts";
import type { ReviewSetup } from "#review/machine/machine.ts";

export const windowRegion = (setup: ReviewSetup) =>
  setup.createStateConfig("open.window", {
    initial: "classify",
    on: {
      WINDOW_CHANGED: { target: ".classify" },
    },
    states: {
      classify: {
        choice: ({ context }) =>
          Match.value(
            context.holding.seal.window.phaseAt(DateTime.makeUnsafe(context.at))
          ).pipe(
            Match.when("normal", () => ({ target: "normal" as const })),
            Match.when("drain", () => ({ target: "drain" as const })),
            Match.when("locked", () => ({ target: "locked" as const })),
            Match.exhaustive
          ),
        type: "choice",
      },
      drain: {
        after: {
          untilLocked: ({ context }) => ({
            context: {
              ...context,
              at: deadlineOf(context.holding.seal),
            },
            target: "locked",
          }),
        },
      },
      locked: {},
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
    },
  });
