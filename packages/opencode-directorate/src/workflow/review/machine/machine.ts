import { setupEffect } from "@xstate/effect";
import { Duration } from "effect";

import { dueOnStart } from "../decision.ts";
import { ReviewDesk } from "../desk.ts";
import { captureLogic } from "../effect/capture.ts";
import { epilogueLogic } from "../effect/epilogue.ts";
import { fileLogic } from "../effect/file.ts";
import { foreignRecoveryLifetime } from "../effect/foreign-recovery-lifetime.ts";
import { freshLogic } from "../effect/fresh.ts";
import { probeLogic } from "../effect/probe.ts";
import { refreshLogic } from "../effect/refresh.ts";
import { restoreLogic } from "../effect/restore.ts";
import { settingsLogic } from "../effect/settings.ts";
import { transactLogic } from "../effect/transact.ts";
import { wakeLogic } from "../effect/wake.ts";
import { RecoveryProducer } from "../foreign-recovery.ts";
import { reconcileLogic } from "../logic.ts";
import {
  LaunchOriginSchema,
  ReviewHoldingSchema,
  ReviewRecoveryTurnSchema,
  ReviewSchemas,
  ReviewStates,
} from "../protocol.ts";
import {
  closingRegion,
  REPORTED_LAUNCH_LINGER,
  REPORTED_LINGER,
} from "./closing.ts";
import {
  deadlineOf,
  heldRecord,
  holdingAtStart,
  holds,
  launchesOf,
  tookOrigin,
  unserved,
} from "./context.ts";
import { holdRegion } from "./hold.ts";
import { activeReviewSnapshot } from "./selectors.ts";
import { settingsRegion } from "./settings.ts";
import { REVIEW_WATCH, watchRegion } from "./watch.ts";
import { windowRegion } from "./window.ts";
import { workRegion } from "./work.ts";

const setup = setupEffect({
  actions: {
    line: (answer) => ReviewDesk.use((desk) => desk.line(answer)),
    recoverForeign: ({ self, ...turn }) =>
      RecoveryProducer.use((producer) =>
        producer.start(turn, (outcome) => {
          if (activeReviewSnapshot(self.getSnapshot())) {
            self.send({ ...outcome, type: "RECOVERED_FOREIGN" });
          }
        })
      ),
    trip: ({ requestId }) => ReviewDesk.use((desk) => desk.cancel(requestId)),
  },
  actors: {
    capture: captureLogic,
    epilogue: epilogueLogic,
    file: fileLogic,
    foreignRecoveryLifetime,
    fresh: freshLogic,
    probe: probeLogic,
    reconcile: reconcileLogic,
    refresh: refreshLogic,
    restore: restoreLogic,
    settings: settingsLogic,
    transact: transactLogic,
    wake: wakeLogic,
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
    untilLock: ({ context }) =>
      holds(context)
        ? Math.max(0, deadlineOf(context.holding.seal) - context.at)
        : 0,
    untilOverdue: ({ context }) =>
      holds(context)
        ? Math.max(0, context.holding.seal.window.filingStartsAt - context.at)
        : 0,
    watch: () => Duration.toMillis(REVIEW_WATCH),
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
    due: dueOnStart(input),
    foreignTurn: ReviewRecoveryTurnSchema.make(0),
    holder: input.holder,
    holding: holdingAtStart(input),
    id: input.id,
    launches: launchesOf(input.seal),
    loadedAt: input.loadedAt,
    taken: [],
  }),
  id: "review",
  initial: "restore",
  on: {
    LAUNCH: ({ context, event }) => ({
      context: {
        ...context,
        launches: [
          ...context.launches.filter((l) => l.call !== event.call),
          LaunchOriginSchema.make({ call: event.call, parent: event.parent }),
        ],
      },
    }),
    RECONCILE: ({ context }) => ({
      context: { ...context, due: { ...context.due, reconcile: true } },
    }),
    RECOVERED_FOREIGN: {},
    TAKE_ORIGIN: ({ context, event }) => ({
      context: tookOrigin(context, event),
    }),
    YIELD: { target: ".yielded" },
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
        src: "capture",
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
        hold: holdRegion(setup),
        settings: settingsRegion(setup),
        watch: watchRegion(setup),
        window: windowRegion(setup),
        work: workRegion(setup),
      },
      type: "parallel",
    },
    restore: {
      always: ({ context }) =>
        ReviewHoldingSchema.match(context.holding, {
          Capturing: (holding) => ({
            context: { holding },
            target: "capturing" as const,
          }),
          Held: (holding) => ({
            context: { holding },
            target:
              holding.seal.reportedAt === undefined
                ? ("open" as const)
                : ("closing" as const),
          }),
          Unheld: () => ({ target: "discarded" as const }),
        }),
    },
    sealed: { type: "final" },
    yielded: { type: "final" },
  },
});
