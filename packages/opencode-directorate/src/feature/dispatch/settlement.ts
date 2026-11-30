// Settlement: the one machine that decides how a run moves when the Liaison launches it, its child is claimed, its
// follow-up is queued, delivered, or cancelled, its execution ends, it resumes, the subagent tool returns, or a reload
// reads the host's record. Each step is pure: it restores a machine from the stored run and computes the next one, so
// every callback decides from the record it just read under `Sessions.mutate`, and a failed write leaves nothing behind.
import type { Session } from "@opencode/schema/session";
import type { SessionMessage } from "@opencode/schema/session-message";
import { setupEffect } from "@xstate/effect";
import { DateTime, Equal, Schema } from "effect";
import { initialTransition, transition } from "xstate";
import type { EventFromLogic } from "xstate";

import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../../platform/host-id.ts";
import type { CallId, MessageId, SessionId } from "../../platform/host-id.ts";
import {
  hostMessageCreatedAt,
  isHostOutcomeSucceeded,
  isUserInput,
  hostIdleMessages,
} from "../../platform/platform.ts";
import type { Seal } from "../../seal/record.ts";
import {
  Dispatch,
  followUpPrompt,
  isCompleted,
  isFailedStatus,
  isLaunching,
  isRunning,
  isRunningStatus,
  isTerminal,
  launchTitle,
  ReturnStatusSchema,
  TerminalStatusSchema,
} from "./lifecycle.ts";
import type { TerminalStatus } from "./lifecycle.ts";

/**
 * What says a session's execution ended: a session.idle event; an execution event, which also settles delivered
 * follow-ups and may fail a completed run; or the host's own record, read after a reload, which settles only the
 * outstanding runs that were no follow-up.
 */
const EndMarkerSchema = Schema.Literals(["idle", "execution", "record"]);

export type EndMarker = typeof EndMarkerSchema.Type;

/** An end that settles follow-ups already delivered. */
const settlesDelivered = Schema.is(
  EndMarkerSchema.pick(["execution", "record"])
);

/** An end read from the host's record after a reload. */
const isRecordEnd = Schema.is(EndMarkerSchema.pick(["record"]));

/** How a run ended: its final state, as seal.json names it, and when. */
const RunEndSchema = Schema.Struct({
  endedAt: Schema.DateTimeUtc,
  status: TerminalStatusSchema,
});

const RunSchema = Schema.Struct({ run: Dispatch });

// ---------- Recovery reads: what the host showed, and whether it still shows it ----------

/**
 * What one read of the host showed of a session: when its latest execution began and when its latest one ended, in
 * milliseconds that several executions can share; the id of its history's last message, which no other message has;
 * and whether that message marks a turn's end.
 */
const SightingSchema = Schema.Struct({
  busy: Schema.optional(Schema.DateTimeUtc),
  ended: Schema.Boolean,
  idle: Schema.optional(Schema.DateTimeUtc),
  last: Schema.optional(MessageIdSchema),
});

/**
 * A recovery read: the session's record and history, read before the door, and both read again inside it (none if
 * the host no longer has the session). `orphaned`: the sweep found it left mid-turn by a restart, with no end to show.
 */
const RereadSchema = Schema.Struct({
  again: Schema.optional(SightingSchema),
  orphaned: Schema.Boolean,
  read: SightingSchema,
});

export type Reread = typeof RereadSchema.Type;

/** What the host showed of a session in its record `info` and its history `messages`. */
export const sighted = (
  info: Session.Info,
  messages: readonly SessionMessage.Info[]
) => ({
  busy: info.time.busy,
  ended: hostIdleMessages(messages.slice(-1)).length > 0,
  idle: info.time.idle,
  last: messages.at(-1)?.id,
});

/**
 * A recovery read is still the session's latest word: the end it read is the session's last message, unless a restart
 * orphaned the turn, and the host still shows it, with no execution begun or ended since. Times alone cannot tell
 * either: the host stamps each end past the last, even within one millisecond, so an execution that began in that
 * millisecond can follow an end yet look older than it, or leave the times as they were. Every execution leaves
 * messages, so the history's last message must be the same one (or none, both times). A history the host could not
 * read again proves nothing. A live event (no read) always stands.
 */
const stands = (seen: Reread | undefined) =>
  seen === undefined ||
  ((seen.orphaned || seen.read.ended) &&
    seen.again !== undefined &&
    seen.read.last === seen.again.last &&
    Equal.equals(seen.read.busy, seen.again.busy) &&
    Equal.equals(seen.read.idle, seen.again.idle));

// ---------- Follow-up evidence: kept apart from the run's status ----------

/** A follow-up whose prompt has not been seen in the child's inbox yet. */
const unqueued = (run: Dispatch) =>
  run.followUp !== undefined && run.followUp.inbox === undefined;

/** A follow-up still queued in the child's inbox as `inbox`. */
const queuedAs = (run: Dispatch, inbox: MessageId) =>
  run.followUp?.inbox === inbox && !run.followUp.delivered;

/** A follow-up whose prompt left the inbox and reached the child. */
const delivered = (run: Dispatch) => run.followUp?.delivered === true;

/**
 * An execution end is evidence for `run`: it ended in the run's session, after the run began, or, for a follow-up, after
 * its prompt was delivered. An execution can drain several delivered prompts, but never settles one still in the inbox.
 */
const endsRun = (
  run: Dispatch,
  session: SessionId,
  endedAt: DateTime.Utc,
  marker: EndMarker
) =>
  run.session === session &&
  (run.followUp
    ? settlesDelivered(marker) && delivered(run)
    : DateTime.toEpochMillis(run.startedAt) <= DateTime.toEpochMillis(endedAt));

/** The promoted user input that delivered a follow-up: its exact inbox id, or its exact prompt after the run began. */
const promotedInput = (
  run: Dispatch,
  messages: readonly SessionMessage.Info[]
) => {
  const inbox = run.followUp?.inbox;

  const input = messages.findIndex(
    (message) =>
      isUserInput(message) &&
      (inbox
        ? message.id === inbox
        : message.text === followUpPrompt(run) &&
          DateTime.toEpochMillis(hostMessageCreatedAt(message)) >=
            DateTime.toEpochMillis(run.startedAt))
  );

  const found = messages[input];

  if (!found) {
    return;
  }

  // A promoted follow-up belongs to the first terminal marker after that exact input.
  const [turn] = hostIdleMessages(messages.slice(input + 1));

  return {
    ended:
      turn &&
      RunEndSchema.make({
        endedAt: turn.time.created,
        status: isHostOutcomeSucceeded(turn.outcome) ? "completed" : "failed",
      }),
    inbox: found.id,
  };
};

// ---------- The machine ----------

/** The state a run's stored status names; every decision enters the state of the run it produced. */
const enter = (run: Dispatch) => {
  const context = { run };

  if (isLaunching(run)) {
    return { context, target: "#dispatch.outstanding.launching" } as const;
  }

  if (isRunning(run)) {
    return { context, target: "#dispatch.outstanding.running" } as const;
  }

  return isCompleted(run)
    ? ({ context, target: "#dispatch.completed" } as const)
    : ({ context, target: "#dispatch.failed" } as const);
};

/** The run's session's execution ended as `status` at `endedAt`. */
const ended = (run: Dispatch, status: TerminalStatus, endedAt: DateTime.Utc) =>
  enter(new Dispatch({ ...run, endedAt, status }));

const ReturnEventSchema = Schema.Struct({
  call: CallIdSchema,
  endedAt: Schema.DateTimeUtc,
  /** The subagent call errored: a launch it rejected before it ran is withdrawn. */
  errored: Schema.Boolean,
  outcome: ReturnStatusSchema,
  session: Schema.optional(SessionIdSchema),
});

/**
 * The subagent tool returned for this run's call, naming the child's session and how it ended. Failure wins; an outcome
 * the session events already recorded is never undone by a background "running".
 */
const returnedRun = (run: Dispatch, event: typeof ReturnEventSchema.Type) => {
  if (run.call !== event.call) {
    return;
  }

  const linked = event.session ?? run.session;
  const sameSession = linked === run.session;
  const settled = sameSession && isTerminal(run);

  const status =
    isFailedStatus(event.outcome) || !settled ? event.outcome : run.status;

  if (sameSession && run.status === status) {
    return;
  }

  return enter(
    new Dispatch({
      ...run,
      endedAt: isRunningStatus(status)
        ? undefined
        : ((sameSession ? run.endedAt : undefined) ?? event.endedAt),
      session: linked,
      status,
    })
  );
};

const settlement = setupEffect({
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

type SettlementEvent = EventFromLogic<typeof settlement>;

/** One run after `event`: unchanged, rebuilt, or withdrawn (undefined). */
const step = (run: Dispatch, event: SettlementEvent) => {
  const [restored] = initialTransition(settlement, { run });
  const [next] = transition(settlement, restored, event);

  return next.matches("withdrawn") ? undefined : next.context.run;
};

/**
 * Every run of `seal` after the event `eventFor` addresses to it (none for undefined), in order; the seal unchanged
 * (undefined) if no run changed.
 */
const settle = (
  seal: Seal,
  eventFor: (
    run: Dispatch,
    children: readonly Dispatch[]
  ) => SettlementEvent | undefined
) => {
  const children: Dispatch[] = [];
  let changed = false;

  for (const run of seal.children) {
    const event = eventFor(run, children);
    const next = event ? step(run, event) : run;

    changed ||= next !== run;

    if (next) {
      children.push(next);
    }
  }

  return changed ? seal.withDispatches(children) : undefined;
};

/** The Liaison launched an Auditor, Seat, or Compliance run: only a launching run joins the seal. */
export const launched = (seal: Seal, launch: Dispatch) => {
  const [restored] = initialTransition(settlement, { run: launch });

  return restored.matches({ outstanding: "launching" })
    ? seal.withDispatches([...seal.children, launch])
    : undefined;
};

/** OpenCode created child `session`: link it to the first launch it answers, unless the seal already holds it. */
export const claimed = (
  seal: Seal,
  session: SessionId,
  agent: string,
  title: string | undefined
) => {
  const held = seal.children.some((c) => c.session === session);

  // Once a run takes the session, no later run can.
  return settle(seal, (_run, settled) => ({
    agent,
    linked: held || settled.some((c) => c.session === session),
    session,
    title,
    type: "claim",
  }));
};

export const enqueued = (
  seal: Seal,
  session: SessionId,
  inbox: MessageId,
  text: string
) => settle(seal, () => ({ inbox, session, text, type: "enqueue" }));

/** The child's inbox delivered or cancelled follow-up `inbox`. */
export const inboxSettled = (
  seal: Seal,
  session: SessionId,
  inbox: MessageId,
  isDelivered: boolean,
  at: DateTime.Utc
) =>
  settle(seal, () =>
    isDelivered
      ? { inbox, session, type: "deliver" }
      : { at, inbox, session, type: "cancel" }
  );

/**
 * Session `session`'s execution ended as `ending` at `endedAt`, as `marker` reports it; `seen`: the recovery read it
 * came from, unless a live event reported it.
 */
export const finished = (
  seal: Seal,
  session: SessionId,
  ending: TerminalStatus,
  endedAt: DateTime.Utc,
  marker: EndMarker,
  seen?: Reread
) => {
  const latest = seal.children.findLast((c) =>
    endsRun(c, session, endedAt, marker)
  );

  return settle(seal, (run) => ({
    endedAt,
    ending,
    latest: run === latest,
    marker,
    seen,
    session,
    type: "end",
  }));
};

/** Child `session` called a tool: its latest run, if completed, is running again. */
export const resumed = (seal: Seal, session: SessionId) => {
  const latest = seal.children.findLast((c) => c.session === session);

  return settle(seal, (run) => ({
    latest: run === latest,
    session,
    type: "resume",
  }));
};

/**
 * The subagent tool returned for launch `call`. The seal after it, and the child session the saved run names, if it was
 * not withdrawn.
 */
export const returned = (
  seal: Seal,
  call: CallId,
  session: SessionId | undefined,
  outcome: typeof ReturnStatusSchema.Type,
  endedAt: DateTime.Utc,
  errored: boolean
) => {
  const next = settle(seal, () => ({
    call,
    endedAt,
    errored,
    outcome,
    session,
    type: "return",
  }));

  return {
    child: (next ?? seal).children.find((c) => c.call === call)?.session,
    seal: next,
  };
};

/**
 * After a reload, the host's record says session `session` ended as `ending` at `endedAt`: settle each promoted
 * follow-up by its own turn in `messages`, then the outstanding runs that were no follow-up, while the host, read again
 * inside the door, still shows what `seen` read.
 */
export const reconciled = (
  seal: Seal,
  session: SessionId,
  messages: readonly SessionMessage.Info[],
  ending: TerminalStatus,
  endedAt: DateTime.Utc,
  seen: Reread
) => {
  const followed = settle(seal, (run) => {
    const promoted = run.followUp && promotedInput(run, messages);

    return promoted && { ...promoted, seen, session, type: "recover" };
  });

  return (
    finished(followed ?? seal, session, ending, endedAt, "record", seen) ??
    followed
  );
};
