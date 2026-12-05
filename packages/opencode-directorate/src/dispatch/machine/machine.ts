import { setupEffect } from "@xstate/effect";
import type { DateTime } from "effect";

import { dispatchableNamed } from "#agents/agent.ts";
import {
  Dispatch,
  followUpPrompt,
  isCompleted,
  isDispatchRunning,
  isFailedStatus,
  isLaunching,
  isRunningStatus,
  isTerminal,
  launchTitle,
} from "#dispatch/lifecycle.ts";
import type { TerminalStatus } from "#dispatch/lifecycle.ts";
import {
  endsRun,
  SettlementEventSchemas,
  SettlementRunSchema,
  SettlementStates,
} from "#dispatch/protocol.ts";
import type { MessageId } from "#platform/host-id.ts";

const queuedAs = (run: Dispatch, inbox: MessageId) =>
  run.followUp?.inbox === inbox && !run.followUp.delivered;

const endedRun = (
  run: Dispatch,
  status: TerminalStatus,
  endedAt: DateTime.Utc
) => new Dispatch({ ...run, endedAt, status });

const returnedRun = (
  run: Dispatch,
  event: typeof SettlementEventSchemas.return.Type
) => {
  const linked = event.session ?? run.session;
  const sameSession = linked === run.session;
  const settled = sameSession && isTerminal(run);

  const status =
    isFailedStatus(event.outcome) || !settled ? event.outcome : run.status;

  if (sameSession && run.status === status) {
    return;
  }

  return new Dispatch({
    ...run,
    endedAt: isRunningStatus(status)
      ? undefined
      : ((sameSession ? run.endedAt : undefined) ?? event.endedAt),
    session: linked,
    status,
  });
};

const setup = setupEffect({
  schemas: {
    context: SettlementRunSchema,
    events: SettlementEventSchemas,
    input: SettlementRunSchema,
  },
  states: SettlementStates,
});

export const settlement = setup.createMachine({
  context: ({ input }) => input,
  id: "dispatch",
  initial: "restoring",
  on: {
    enqueue: ({ context: { run }, event }) =>
      run.session === event.session &&
      run.followUp !== undefined &&
      run.followUp.inbox === undefined &&
      followUpPrompt(run) === event.text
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
    outstanding: {
      initial: "launching",
      on: {
        cancel: ({ context: { run }, event }) =>
          run.session === event.session && queuedAs(run, event.inbox)
            ? {
                context: { run: endedRun(run, "failed", event.at) },
                target: "#dispatch-failed",
              }
            : undefined,
        deliver: ({ context: { run }, event }) =>
          run.session === event.session && queuedAs(run, event.inbox)
            ? {
                context: {
                  run: new Dispatch({
                    ...run,
                    followUp: { delivered: true, inbox: event.inbox },
                    status: "running",
                  }),
                },
                target: "#dispatch-running",
              }
            : undefined,
        end: ({ context: { run }, event: { evidence, session } }) =>
          endsRun(run, session, evidence)
            ? {
                context: {
                  run: endedRun(run, evidence.status, evidence.endedAt),
                },
                target: isFailedStatus(evidence.status)
                  ? "#dispatch-failed"
                  : "#dispatch-completed",
              }
            : undefined,
      },
      states: {
        launching: {
          id: "dispatch-launching",
          on: {
            claim: ({ context: { run }, event }) =>
              !run.session &&
              dispatchableNamed(event.agent)?.is(run.agent) &&
              launchTitle(run) === event.title
                ? {
                    context: {
                      run: new Dispatch({
                        ...run,
                        session: event.session,
                        status: "running",
                      }),
                    },
                    target: "#dispatch-running",
                  }
                : undefined,
          },
        },
        running: { id: "dispatch-running" },
      },
    },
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
