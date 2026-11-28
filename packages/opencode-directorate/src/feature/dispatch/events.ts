// Dispatch's host-event side: the one ordered session-event consumer, and what OpenCode's session records say about the
// runs a review dispatched.
import type { Plugin } from "@opencode/plugin/effect";
import {
  DateTime,
  Effect,
  Match,
  Option,
  Schedule,
  Schema,
  Stream,
} from "effect";

import { ignore, orWarn, recover } from "../../platform/error.ts";
import type { SessionId } from "../../platform/host-id.ts";
import {
  activity,
  Host,
  idleAt,
  isIdle,
  isOrphaned,
  isRunning,
  isShutdown,
  isSucceeded,
  isUserInput,
  isUserStop,
} from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import { BackgroundWrite, Sessions } from "../../seal/seal.ts";
import { halted } from "../../workflow/review/custody.ts";
import { dispatchableNamed } from "../agents/agent.ts";
import {
  mayBeFollowUp,
  outstandingDispatches,
  perSession,
} from "./lifecycle.ts";
import type { TerminalStatus } from "./lifecycle.ts";
import {
  claimed,
  enqueued,
  finished,
  inboxSettled,
  reconciled,
  sighted,
} from "./settlement.ts";
import type { EndMarker } from "./settlement.ts";

/** Events missed across a reload leave a finished run recorded as running: settle it from the host's own record. */
export const settleChildren = Effect.fn("Directorate.settleChildren")(
  function* settleChildren(seal: Seal) {
    const host = yield* Host;
    const sessions = yield* Sessions;

    /**
     * A session's history, then its record: an execution that begins after the history was read leaves a message there
     * that a later read shows, even if it began within the record's millisecond. None if the host has no such session.
     */
    const history = (sessionID: SessionId) =>
      host.session
        .context({ sessionID })
        .pipe(Effect.asSome, Effect.orElseSucceed(Option.none));

    for (const { session } of perSession(outstandingDispatches(seal))) {
      const before = session ? yield* history(session) : Option.none();

      const info =
        session && Option.isSome(before)
          ? yield* sessions.info(session)
          : undefined;

      const act = info ? yield* activity(host, info) : undefined;

      // A settled session's record was read again after the wait: read its history again too, which ends with that turn
      // unless another began since. An orphaned turn has no end to show, so its history stays the one read first.
      const messages =
        act && isIdle(act.state) ? yield* history(act.session.id) : before;

      // A run that never began has not been orphaned; one that began and will never end has failed.
      if (
        !session ||
        Option.isNone(messages) ||
        !info ||
        !act ||
        isRunning(act.state) ||
        (isOrphaned(act.state) && !act.session.time.busy)
      ) {
        continue;
      }

      const idle = idleAt(act);

      const completed = Option.isSome(idle) && isSucceeded(act.session.outcome);

      const endedAt = Option.isSome(idle)
        ? DateTime.makeUnsafe(idle.value)
        : yield* DateTime.now;

      // The session's last outcome is not proof of how an exact follow-up ended. Read the record and its history again
      // under the lock, without waiting: an end the run resumed after, or any turn since, no longer settles it.
      yield* sessions.mutate(seal.id, BackgroundWrite.make({}), ({ seal: s }) =>
        Effect.gen(function* reconcile() {
          const later = yield* history(session);
          const now = yield* sessions.info(session);

          return {
            out: undefined,
            seal: reconciled(
              s,
              session,
              messages.value,
              completed ? "completed" : "failed",
              endedAt,
              {
                again:
                  now && Option.isSome(later)
                    ? sighted(now, later.value)
                    : undefined,
                orphaned: isOrphaned(act.state),
                read: sighted(act.session, messages.value),
              }
            ),
          };
        })
      );
    }
  }
);

/** The host's session events the consumer reads: every one a review's runs or the ship loop act on. */
export const SessionEventTypeSchema = Schema.Literals([
  "session.created",
  "session.deleted",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.idle",
  "session.moved",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

const subscribe = (host: Plugin.Context) =>
  host.event.subscribe({ types: SessionEventTypeSchema.literals });

/** One of the session events the consumer reads, in the order the host emits them. */
export type SessionEvent = Stream.Success<ReturnType<typeof subscribe>>;

// Running: a child's session is created by the subagent tool before it runs; link it to its launch now, so every later
// event for it finds the review.
const claimChild = Effect.fn("Directorate.claimChild")(function* claimChild(
  sessionID: SessionId,
  parentID: SessionId,
  agent: string,
  title: string | undefined
) {
  if (!dispatchableNamed(agent)) {
    return;
  }

  const sessions = yield* Sessions;
  const store = yield* Records;
  const seal = yield* sessions.active(parentID);

  // Reported between launch and link, even if the Liaison has sealed another review since: stop the child, which no
  // review owns now.
  for (const id of yield* sessions.launchesBy(parentID)) {
    if (id === seal?.id) {
      continue;
    }

    const reported = yield* store.find(id);

    if (reported?.reportedAt && claimed(reported, sessionID, agent, title)) {
      yield* sessions.interrupt(sessionID);

      return;
    }
  }

  if (!seal || seal.ownerSession !== parentID) {
    return;
  }

  // Linked once the seal saved the claim, or if it already held the child.
  const linked = yield* sessions
    .mutate(seal.id, BackgroundWrite.make({}), ({ seal: s }) => {
      const next = claimed(s, sessionID, agent, title);

      return Effect.succeed({
        out:
          next !== undefined || s.children.some((c) => c.session === sessionID),
        seal: next,
      });
    })
    .pipe(orWarn(`could not link ${agent} ${sessionID} to ${seal.id}`, false));

  if (linked) {
    yield* sessions.bind(sessionID, seal.id);
  }
});

const childEvent = Effect.fn("Directorate.childEvent")(function* childEvent(
  sessionID: SessionId,
  change: (s: Seal) => Seal | undefined
) {
  const sessions = yield* Sessions;

  const id =
    (yield* sessions.boundTo(sessionID)) ??
    (yield* sessions.active(sessionID))?.id;

  if (!id) {
    return;
  }

  yield* sessions
    .mutate(id, BackgroundWrite.make({}), ({ seal }) =>
      Effect.succeed({ out: undefined, seal: change(seal) })
    )
    .pipe(ignore(`could not update ${sessionID} in ${id}`, "Warn"));
});

/** A session's execution ended as `ending`: settle its runs. The user stopping the Liaison itself halts the review. */
const ended = (
  event: SessionEvent,
  ending: TerminalStatus,
  marker: EndMarker,
  stopped: boolean
) => {
  const { sessionID } = event.data;
  const at = DateTime.makeUnsafe(event.created);

  return childEvent(sessionID, (s) => {
    const next = finished(s, sessionID, ending, at, marker);

    // The user stopped the Liaison itself: a later successful turn must not read as the review's own.
    return stopped && s.ownerSession === sessionID && !s.halted
      ? halted(next ?? s)
      : next;
  });
};

/** The review's share of one event. */
const forRuns = Match.type<SessionEvent>().pipe(
  Match.discriminatorsExhaustive("type")({
    "session.created": ({ data }) =>
      data.parentID
        ? claimChild(
            data.sessionID,
            data.parentID,
            String(data.agent ?? ""),
            data.title
          )
        : Effect.void,
    "session.deleted": () => Effect.void,
    "session.execution.failed": (event) =>
      ended(event, "failed", "execution", false),
    "session.execution.interrupted": (event) =>
      // OpenCode restores suspended executions and jobs after shutdown.
      isShutdown(event.data.reason)
        ? Effect.void
        : ended(event, "failed", "execution", isUserStop(event.data.reason)),
    "session.execution.succeeded": (event) =>
      ended(event, "completed", "execution", false),
    "session.idle": (event) => ended(event, "completed", "idle", false),
    "session.inbox.cancelled": ({ created, data: { inboxID, sessionID } }) => {
      const at = DateTime.makeUnsafe(created);

      return childEvent(sessionID, (s) =>
        inboxSettled(s, sessionID, inboxID, false, at)
      );
    },
    "session.inbox.delivered": ({ created, data: { inboxID, sessionID } }) => {
      const at = DateTime.makeUnsafe(created);

      return childEvent(sessionID, (s) =>
        inboxSettled(s, sessionID, inboxID, true, at)
      );
    },
    "session.inbox.enqueued": ({ data: { inboxID, item, sessionID } }) => {
      if (!isUserInput(item) || !mayBeFollowUp(item.payload.text)) {
        return Effect.void;
      }

      const { text } = item.payload;

      return childEvent(sessionID, (s) =>
        enqueued(s, sessionID, inboxID, text)
      );
    },
    "session.moved": () => Effect.void,
  })
);

/**
 * The review's share of one session event: it completes once what the event changed in the review is committed, and
 * never fails (a failure is logged). Apply events one at a time, in the host's order: a child's session.created must be
 * applied before its terminal events.
 */
export const applySessionEvent = (event: SessionEvent) =>
  forRuns(event).pipe(recover("session event failed"));

/**
 * The one session-event consumer, in event order: each event is applied before the next is read. `before` hears each
 * event first (the ship loop's share), then the review's runs take theirs.
 */
export const consumeSessionEvents = Effect.fnUntraced(
  function* consumeSessionEvents(
    before: (event: SessionEvent) => Effect.Effect<void>
  ) {
    const host = yield* Host;

    yield* Stream.suspend(() => subscribe(host)).pipe(
      Stream.runForEach((event) =>
        before(event).pipe(Effect.andThen(applySessionEvent(event)))
      ),
      recover("event subscription failed"),
      Effect.repeat(Schedule.spaced("5 seconds")),
      Effect.forkScoped
    );
  }
);
