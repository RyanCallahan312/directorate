import { setupEffect } from "@xstate/effect";

import { endedRun, endsRun, matchesEnqueue, returnedRun } from "../decision.ts";
import {
  Dispatch,
  isCompleted,
  isFailedStatus,
  isLaunching,
  isDispatchRunning,
} from "../lifecycle.ts";
import {
  isRecordEnd,
  SettlementEventSchemas,
  SettlementRunSchema,
  SettlementStates,
} from "../protocol.ts";
import { outstandingState } from "./outstanding.ts";

const setup = setupEffect({
  schemas: {
    context: SettlementRunSchema,
    events: SettlementEventSchemas,
    input: SettlementRunSchema,
  },
  states: SettlementStates,
});

export type SettlementSetup = typeof setup;

export const settlement = setup.createMachine({
  context: ({ input }) => input,
  id: "dispatch",
  initial: "restoring",
  on: {
    enqueue: ({ context: { run }, event }) =>
      matchesEnqueue(run, event)
        ? {
            context: {
              run: new Dispatch({ ...run, followUp: { inbox: event.inbox } }),
            },
          }
        : undefined,
    return: ({ context: { run }, event }) => {
      if (run.call !== event.call) {
        return;
      }

      if (isLaunching(run) && event.errored) {
        return { target: "#dispatch-withdrawn" };
      }

      const next = returnedRun(run, event);

      if (!next) {
        return;
      }

      const context = { run: next };

      if (isDispatchRunning(next)) {
        return { context, target: "#dispatch-running" };
      }

      return {
        context,
        target: isCompleted(next) ? "#dispatch-completed" : "#dispatch-failed",
      };
    },
  },
  states: {
    completed: {
      id: "dispatch-completed",
      on: {
        end: ({ context: { run }, event: { evidence, latest, session } }) =>
          endsRun(run, session, evidence) &&
          !isRecordEnd(evidence) &&
          isFailedStatus(evidence.status) &&
          latest &&
          !run.followUp
            ? {
                context: {
                  run: endedRun(run, evidence.status, evidence.endedAt),
                },
                target: "#dispatch-failed",
              }
            : undefined,
        resume: ({ context: { run }, event }) =>
          run.session === event.session && event.latest
            ? {
                context: {
                  run: new Dispatch({
                    ...run,
                    endedAt: undefined,
                    status: "running",
                  }),
                },
                target: "#dispatch-running",
              }
            : undefined,
      },
    },
    failed: { id: "dispatch-failed" },
    outstanding: outstandingState(setup),
    restoring: {
      choice: ({ context: { run } }) => {
        if (isLaunching(run)) {
          return { target: "#dispatch-launching" };
        }

        if (isDispatchRunning(run)) {
          return { target: "#dispatch-running" };
        }

        return {
          target: isCompleted(run) ? "#dispatch-completed" : "#dispatch-failed",
        };
      },
      type: "choice",
    },
    withdrawn: { id: "dispatch-withdrawn", type: "final" },
  },
});
