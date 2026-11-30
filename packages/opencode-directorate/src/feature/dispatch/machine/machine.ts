import { setupEffect } from "@xstate/effect";
import { Schema } from "effect";

import { MessageIdSchema, SessionIdSchema } from "../../../platform/host-id.ts";
import {
  delivered,
  ended,
  endsRun,
  enter,
  isRecordEnd,
  queuedAs,
  returnedRun,
  stands,
  unqueued,
} from "../decision.ts";
import {
  Dispatch,
  followUpPrompt,
  isFailedStatus,
  launchTitle,
  TerminalStatusSchema,
} from "../lifecycle.ts";
import {
  EndMarkerSchema,
  RereadSchema,
  ReturnEventSchema,
  RunEndSchema,
  RunSchema,
} from "../protocol.ts";

export const settlement = setupEffect({
  schemas: {
    context: RunSchema,
    events: {
      /** The child's inbox dropped follow-up `inbox` without delivering it. */
      cancel: Schema.Struct({
        at: Schema.DateTimeUtc,
        inbox: MessageIdSchema,
        session: SessionIdSchema,
      }),
      /** OpenCode created the child session the launch titled. `linked`: this seal already holds that session. */
      claim: Schema.Struct({
        agent: Schema.String,
        linked: Schema.Boolean,
        session: SessionIdSchema,
        title: Schema.optional(Schema.String),
      }),
      /** The child's inbox delivered follow-up `inbox`. */
      deliver: Schema.Struct({
        inbox: MessageIdSchema,
        session: SessionIdSchema,
      }),
      /**
       * A session's execution ended. `latest`: this is the session's last run the end is evidence for. `seen`: the
       * recovery read the end came from, if it came from the host's record rather than a live event.
       */
      end: Schema.Struct({
        endedAt: Schema.DateTimeUtc,
        ending: TerminalStatusSchema,
        latest: Schema.Boolean,
        marker: EndMarkerSchema,
        seen: Schema.optional(RereadSchema),
        session: SessionIdSchema,
      }),
      /** The child's inbox queued the marked prompt `text` as `inbox`. */
      enqueue: Schema.Struct({
        inbox: MessageIdSchema,
        session: SessionIdSchema,
        text: Schema.String,
      }),
      /**
       * After a reload, the host's record shows this run's follow-up promoted as `inbox`, and how its turn ended, as the
       * recovery read `seen` showed it.
       */
      recover: Schema.Struct({
        ended: Schema.optional(RunEndSchema),
        inbox: MessageIdSchema,
        seen: RereadSchema,
        session: SessionIdSchema,
      }),
      /** The child called a tool. `latest`: this is its session's latest run. */
      resume: Schema.Struct({
        latest: Schema.Boolean,
        session: SessionIdSchema,
      }),
      return: ReturnEventSchema,
    },
    input: RunSchema,
  },
}).createMachine({
  context: ({ input }) => input,
  id: "dispatch",
  initial: "restoring",
  on: {
    enqueue: ({ context: { run }, event }) =>
      run.session === event.session &&
      unqueued(run) &&
      followUpPrompt(run) === event.text
        ? {
            context: {
              run: new Dispatch({ ...run, followUp: { inbox: event.inbox } }),
            },
          }
        : undefined,
  },
  states: {
    completed: {
      on: {
        // A later failure fails the latest ordinary run that completed, unless the host's record reports it.
        end: ({ context: { run }, event }) =>
          endsRun(run, event.session, event.endedAt, event.marker) &&
          !isRecordEnd(event.marker) &&
          isFailedStatus(event.ending) &&
          event.latest &&
          !run.followUp
            ? ended(run, event.ending, event.endedAt)
            : undefined,
        // A completed run doing more work without a new launch is running again.
        resume: ({ context: { run }, event }) =>
          run.session === event.session && event.latest
            ? enter(
                new Dispatch({ ...run, endedAt: undefined, status: "running" })
              )
            : undefined,
        return: ({ context: { run }, event }) => returnedRun(run, event),
      },
    },
    failed: {
      on: {
        return: ({ context: { run }, event }) => returnedRun(run, event),
      },
    },
    outstanding: {
      initial: "launching",
      on: {
        cancel: ({ context: { run }, event }) =>
          run.session === event.session && queuedAs(run, event.inbox)
            ? ended(run, "failed", event.at)
            : undefined,
        deliver: ({ context: { run }, event }) =>
          run.session === event.session && queuedAs(run, event.inbox)
            ? enter(
                new Dispatch({
                  ...run,
                  followUp: { delivered: true, inbox: event.inbox },
                  status: "running",
                })
              )
            : undefined,
        // The host's record settles only the outstanding runs that were no follow-up, and only while it still stands: a
        // resumed run keeps its start, so an end read before it resumed would otherwise pass for its own.
        end: ({ context: { run }, event }) =>
          stands(event.seen) &&
          endsRun(run, event.session, event.endedAt, event.marker) &&
          (!isRecordEnd(event.marker) || !run.followUp)
            ? ended(run, event.ending, event.endedAt)
            : undefined,
        // The session's last outcome is not proof of how an exact follow-up ended; its own turn is.
        recover: ({ context: { run }, event }) =>
          stands(event.seen) &&
          run.session === event.session &&
          run.followUp &&
          (event.ended || !delivered(run))
            ? enter(
                new Dispatch({
                  ...run,
                  followUp: { delivered: true, inbox: event.inbox },
                  status: "running",
                  ...event.ended,
                })
              )
            : undefined,
      },
      states: {
        launching: {
          on: {
            // Claim only the launch whose correlation suffix was sent to OpenCode.
            claim: ({ context: { run }, event }) =>
              !event.linked &&
              !run.session &&
              run.agent === event.agent &&
              launchTitle(run) === event.title
                ? enter(
                    new Dispatch({
                      ...run,
                      session: event.session,
                      status: "running",
                    })
                  )
                : undefined,
            // Rejected before it ran: the subagent tool checks permission (drain, lockdown, rules) after this launch
            // registered, so there is no child, and no failure to report.
            return: ({ context: { run }, event }) => {
              if (run.call !== event.call) {
                return;
              }

              return event.errored
                ? { target: "#dispatch.withdrawn" }
                : returnedRun(run, event);
            },
          },
        },
        running: {
          on: {
            return: ({ context: { run }, event }) => returnedRun(run, event),
          },
        },
      },
    },
    restoring: { always: ({ context: { run } }) => enter(run) },
    withdrawn: { type: "final" },
  },
});
