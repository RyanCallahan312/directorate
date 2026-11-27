// Dispatch's host-event side: the one ordered session-event consumer, and what OpenCode's session records say about the
// runs a review dispatched.
import type { Plugin } from "@opencode/plugin/effect";
import type { SessionMessage } from "@opencode/schema/session-message";
import { DateTime, Effect, Match, Option, Schedule, Stream } from "effect";

import { ignore, orWarn, recover } from "../../platform/error.ts";
import type { SessionId } from "../../platform/host-id.ts";
import {
  activity,
  createdAt,
  Host,
  idleAt,
  isOrphaned,
  isRunning,
  isShutdown,
  isSucceeded,
  isUserInput,
  isUserStop,
  turns,
} from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import { BackgroundWrite, Sessions } from "../../seal/seal.ts";
import { halted } from "../../workflow/review/custody.ts";
import { dispatchableNamed } from "../agents/agent.ts";
import type { Launches } from "./launch.ts";
import {
  claimed,
  enqueued,
  finished,
  followUpPrompt,
  followUpRecovered,
  inboxSettled,
  isOutstanding,
  mayBeFollowUp,
  outstandingDispatches,
  perSession,
  update,
} from "./lifecycle.ts";
import type { EndMarker, TerminalStatus } from "./lifecycle.ts";

/** A promoted follow-up belongs to the first terminal marker after that exact input. */
const recoverFollowUps = (
  seal: Seal,
  session: SessionId,
  messages: readonly SessionMessage.Info[]
) =>
  update(seal, (child) => {
    if (child.session !== session || !child.followUp || !isOutstanding(child)) {
      return child;
    }

    const { inbox } = child.followUp;

    const input = messages.findIndex(
      (message) =>
        isUserInput(message) &&
        (inbox
          ? message.id === inbox
          : message.text === followUpPrompt(child) &&
            createdAt(message) >= DateTime.toEpochMillis(child.startedAt))
    );

    const delivered = messages[input];

    if (!delivered) {
      return child;
    }

    const [turn] = turns(messages.slice(input + 1));

    if (!turn && child.followUp.delivered) {
      return child;
    }

    return followUpRecovered(
      child,
      delivered.id,
      turn && {
        endedAt: turn.time.created,
        status: isSucceeded(turn.outcome) ? "completed" : "failed",
      }
    );
  });

/** Events missed across a reload leave a finished run recorded as running: settle it from the host's own record. */
export const settleChildren = Effect.fn("Directorate.settleChildren")(
  function* settleChildren(seal: Seal) {
    const host = yield* Host;
    const sessions = yield* Sessions;
    const outstanding = outstandingDispatches(seal);

    for (const { session } of perSession(outstanding)) {
      const info = session ? yield* sessions.info(session) : undefined;
      const act = info ? yield* activity(host, info) : undefined;

      // A run that never began has not been orphaned; one that began and will never end has failed.
      if (
        !session ||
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

      const messages = outstanding.some(
        (run) => run.session === session && run.followUp
      )
        ? yield* host.session.context({ sessionID: act.session.id })
        : [];

      // The session's last outcome is not proof of how an exact follow-up ended.
      yield* sessions.mutate(
        seal.id,
        BackgroundWrite.make({}),
        ({ seal: s }) => {
          const followed = recoverFollowUps(s, session, messages);

          return Effect.succeed({
            out: undefined,
            seal:
              finished(
                followed ?? s,
                session,
                completed ? "completed" : "failed",
                endedAt,
                "record"
              ) ?? followed,
          });
        }
      );
    }
  }
);

const subscribe = (host: Plugin.Context) =>
  host.event.subscribe({
    types: [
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
    ],
  });

/** One of the session events the consumer reads, in the order the host emits them. */
export type SessionEvent = Stream.Success<ReturnType<typeof subscribe>>;

/**
 * The one session-event consumer, in event order: a child's session.created is always handled before its terminal
 * events. `before` hears each event first (the ship loop's share), then the review's runs take theirs.
 */
export const consumeSessionEvents = Effect.fnUntraced(
  function* consumeSessionEvents(
    before: (event: SessionEvent) => Effect.Effect<void>,
    launches: Launches
  ) {
    const host = yield* Host;
    const sessions = yield* Sessions;
    const store = yield* Records;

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

      const seal = yield* sessions.active(parentID);

      // Reported between launch and link, even if the Liaison has sealed another review since: stop the child, which no
      // review owns now.
      for (const id of yield* launches.launchesBy(parentID)) {
        if (id === seal?.id) {
          continue;
        }

        const reported = yield* store.find(id);

        if (
          reported?.reportedAt &&
          claimed(reported, sessionID, agent, title)
        ) {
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
              next !== undefined ||
              s.children.some((c) => c.session === sessionID),
            seal: next,
          });
        })
        .pipe(
          orWarn(`could not link ${agent} ${sessionID} to ${seal.id}`, false)
        );

      if (linked) {
        yield* sessions.bind(sessionID, seal.id);
      }
    });

    const childEvent = Effect.fn("Directorate.childEvent")(function* childEvent(
      sessionID: SessionId,
      change: (s: Seal) => Seal | undefined
    ) {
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
            : ended(
                event,
                "failed",
                "execution",
                isUserStop(event.data.reason)
              ),
        "session.execution.succeeded": (event) =>
          ended(event, "completed", "execution", false),
        "session.idle": (event) => ended(event, "completed", "idle", false),
        "session.inbox.cancelled": ({
          created,
          data: { inboxID, sessionID },
        }) => {
          const at = DateTime.makeUnsafe(created);

          return childEvent(sessionID, (s) =>
            inboxSettled(s, sessionID, inboxID, false, at)
          );
        },
        "session.inbox.delivered": ({
          created,
          data: { inboxID, sessionID },
        }) => {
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

    yield* Stream.suspend(() => subscribe(host)).pipe(
      Stream.runForEach((event) =>
        before(event).pipe(Effect.andThen(forRuns(event)))
      ),
      recover("event subscription failed"),
      Effect.repeat(Schedule.spaced("5 seconds")),
      Effect.forkScoped
    );
  }
);
