import { setupEffect } from "@xstate/effect";
import { Duration } from "effect";

import { ReviewDesk } from "#review/door.ts";
import { fileLogic } from "#review/effect/file.ts";
import {
  finishLogic,
  restoreLogic,
  settingsLogic,
  transactLogic,
} from "#review/effect/invokes.ts";
import {
  closingRegion,
  REPORTED_LAUNCH_LINGER,
  REPORTED_LINGER,
} from "#review/machine/closing.ts";
import {
  deadlineOf,
  heldRecord,
  holdingAtStart,
  holds,
  launchesOf,
  recordLaunch,
  tookOrigin,
  unserved,
} from "#review/machine/context.ts";
import { settingsRegion } from "#review/machine/settings.ts";
import { windowRegion } from "#review/machine/window.ts";
import { workRegion } from "#review/machine/work.ts";
import {
  ReviewHoldingSchema,
  ReviewSchemas,
  ReviewStates,
} from "#review/protocol.ts";

const setup = setupEffect({
  actions: {
    line: (answer) => ReviewDesk.use((desk) => desk.line(answer)),
    trip: ({ requestId }) => ReviewDesk.use((desk) => desk.cancel(requestId)),
  },
  actors: {
    finish: finishLogic,
    file: fileLogic,
    restore: restoreLogic,
    settings: settingsLogic,
    transact: transactLogic,
  },
  delays: {
    linger: ({ context }) =>
      Duration.toMillis(
        context.launches.length ? REPORTED_LAUNCH_LINGER : REPORTED_LINGER
      ),
    untilDrain: ({ context }) =>
      holds(context)
        ? Math.max(0, context.holding.seal.window.drainsAt - context.at)
        : 0,
    untilLocked: ({ context }) =>
      holds(context)
        ? Math.max(0, deadlineOf(context.holding.seal) - context.at)
        : 0,
  },
  schemas: ReviewSchemas,
  states: ReviewStates,
});

export type ReviewSetup = typeof setup;

export const reviewMachine = setup.createMachine({
  context: ({ input }) => ({
    accepted: undefined,
    asking: [],
    at: input.at,
    holding: holdingAtStart(input),
    id: input.id,
    launches: launchesOf(input.seal),
    taken: [],
  }),
  id: "review",
  initial: "restore",
  on: {
    LAUNCH: ({ context, event }) => ({ context: recordLaunch(context, event) }),
    TAKE_ORIGIN: ({ context, event }) => ({
      context: tookOrigin(context, event),
    }),
    cancel: ({ actions, event, self }, enq) => {
      enq(actions.trip, { requestId: event.requestId, self });
    },
  },
  states: {
    capturing: {
      invoke: {
        input: ({ context }) => ({
          id: context.id,
          requestId: context.holding.requestId,
        }),
        onDone: ({ event }) => {
          const holding = heldRecord(event.output.seal, event.output.version);
          const { at } = event.output;

          return ReviewHoldingSchema.guards.Held(holding)
            ? { context: { at, holding }, target: "open" }
            : { context: { at, holding }, target: "discarded" };
        },
        onError: { target: "discarded" },
        src: "transact",
      },
      on: {
        GET_SETTINGS_LINE: ({ actions, event, self }, enq) => {
          enq(actions.line, { ...unserved([event.requestId]), self });
        },
      },
      tags: ["busy"],
    },
    closing: closingRegion(setup),
    discarded: { type: "final" },
    open: {
      states: {
        settings: settingsRegion(setup),
        window: windowRegion(setup),
        work: workRegion(setup),
      },
      type: "parallel",
    },
    restore: {
      choice: ({ context }) =>
        ReviewHoldingSchema.match(context.holding, {
          Capturing: () => ({ target: "capturing" as const }),
          Held: (holding) => ({
            target:
              holding.seal.reportedAt === undefined
                ? ("open" as const)
                : ("closing" as const),
          }),
          Unheld: () => ({ target: "discarded" as const }),
        }),
      type: "choice",
    },
    sealed: { type: "final" },
  },
});
