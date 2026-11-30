import {
  delivered,
  endedRun,
  endsRun,
  matchesClaim,
  queuedAs,
  stands,
} from "../decision.ts";
import { Dispatch, isFailedStatus } from "../lifecycle.ts";
import { isRecordEnd } from "../protocol.ts";
import type { SettlementSetup } from "./machine.ts";

export const outstandingState = (setup: SettlementSetup) =>
  setup.createStateConfig("outstanding", {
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
        (!isRecordEnd(evidence) || stands(evidence.seen)) &&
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
      recover: ({ context: { run }, event }) => {
        if (
          !stands(event.seen) ||
          run.session !== event.session ||
          !run.followUp ||
          (!event.ended && delivered(run))
        ) {
          return;
        }

        const context = {
          run: new Dispatch({
            ...run,
            followUp: { delivered: true, inbox: event.inbox },
            status: "running",
            ...event.ended,
          }),
        };

        if (!event.ended) {
          return { context, target: "#dispatch-running" };
        }

        return {
          context,
          target: isFailedStatus(event.ended.status)
            ? "#dispatch-failed"
            : "#dispatch-completed",
        };
      },
    },
    states: {
      launching: {
        id: "dispatch-launching",
        on: {
          claim: ({ context: { run }, event }) =>
            matchesClaim(run, event)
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
  });
