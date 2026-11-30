// Dispatch's host-event side: the review's share of each session event the Station's tap hears, and what OpenCode's
// session records say about the runs a review dispatched.
import type { Plugin } from "@opencode/plugin/effect";
import {
  Cause,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Match,
  Option,
  Predicate,
  Schema,
} from "effect";
import type { Stream } from "effect";

import { SessionIdSchema } from "../../platform/host-id.ts";
import type { SessionId } from "../../platform/host-id.ts";
import type { HostEvent } from "../../platform/platform.ts";
import {
  readHostSessionActivity,
  AskTimedOut,
  beforeHookDeadline,
  ClaimContested,
  SessionHints,
  WriterCarryover,
  HOOK_DEADLINE,
  Host,
  hostSessionIdleAt,
  isHostSessionIdle,
  isHostSessionOrphaned,
  isHostSessionRunning,
  isShutdown,
  isHostOutcomeSucceeded,
  isUserInput,
  isUserStop,
  MailroomClosed,
  NotAdmitted,
  oweEvent,
  reviewClaim,
  TappedAt,
  WriterStopped,
} from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { Revision } from "../../seal/door.ts";
import type { Seal } from "../../seal/record.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";
import type { SealId } from "../../seal/seal-id.ts";
import {
  BackgroundWrite,
  LaunchOrigins,
  ReviewDoor,
  ReviewReconciliation,
  SessionRouting,
  Sessions,
} from "../../seal/seal.ts";
import type { DoorReview } from "../../seal/seal.ts";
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

/** Whether a write's failure is the Mailroom's: the write never ran, or its writer stopped before it answered. */
const isMailroomFailure = Schema.is(
  Schema.Union([
    AskTimedOut,
    ClaimContested,
    MailroomClosed,
    NotAdmitted,
    WriterStopped,
  ])
);

/** Whether `cause` says the write never reached its review: it may not have run, and what it carried is still owed. */
const undelivered = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) => Cause.isFailReason(reason) && isMailroomFailure(reason.error)
  );

/** What a write a hook or the tap queued does once it committed: nothing, unless its caller says. */
const nothingAfter = () => Effect.void;

/**
 * A write a host hook makes to review `sealId`, queued now on the review (`Sessions.post`): from then on it belongs to
 * the review's Pump and the activation, never to the hook, which waits for it until the hook's deadline (`answered`). It
 * is never withdrawn at that deadline: it keeps its place in the review's queue, behind a long refresh or filing, bounded by
 * the door's own deadline. `after` runs once it committed, in the same ownership; one that fails, or never runs, is
 * logged as `label` and marks the review due to settle its runs from the host's record, so what it carried is not lost.
 * `settled`: the write's outcome, which the hook waits on.
 */
export const hookWrite = <T extends Revision<unknown>, E>(
  sessions: typeof Sessions.Service,
  sealId: SealId,
  label: string,
  transition: (review: DoorReview) => Effect.Effect<T, E>,
  after: (out: T["out"] | undefined) => Effect.Effect<void> = nothingAfter
) =>
  sessions.post(sealId, BackgroundWrite.make({}), transition, (exit) =>
    Exit.match(exit, {
      onFailure: (cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning(
              `[directorate] ${label}: ${Cause.pretty(cause)}`
            ).pipe(Effect.andThen(sessions.reconcile(sealId))),
      onSuccess: after,
    })
  );

/** A hook write's answer if it came within the hook's deadline; none if it failed or is still queued. */
export const answered = <A, E>(write: Effect.Effect<A, E>) =>
  write.pipe(
    Effect.asSome,
    beforeHookDeadline("the review"),
    Effect.orElseSucceed(() => Option.none<A>())
  );

/** Who answers for a tap write's failure: the tap, while it still waits, or the write itself once the tap moved on. */
const AnswerableSchema = Schema.Literals(["tap", "write"]);

/** A tap write to review `seal` failed while the tap waited: the share fails, and the review reconciles. */
export class TapWriteFailed extends Schema.TaggedError<
  TapWriteFailed,
  { readonly brand: unique symbol }
>()("TapWriteFailed", { message: Schema.String, seal: SealIdSchema }) {}

/**
 * The tap's write of `event`'s news to review `sealId`, queued now on the review (`Sessions.post`), and the tap's wait
 * for it: at most HOOK_DEADLINE. From then on the write belongs to the review's Pump and the activation, never to the
 * tap. A write that fails while the tap waits fails the tap's share (the Station then marks the review to reconcile from
 * the host's record); one still queued at the deadline (behind a long refresh or filing) keeps its place, is never
 * withdrawn, and answers for itself: if it fails later, it marks the review due to reconcile, logged as `label`.
 * Whichever comes first, the failure or the deadline, decides who answers for it, so it is answered once. A write that
 * never reached its review (the activation closed or stood down, or its writer stopped first, or it was interrupted
 * unheard) owes `event` again to the tap of the Location that heard it, which applies it once more, since the host's
 * record does not show everything it carried; its review is marked owed a reconciliation too.
 */
export const tapWrite = <T extends Revision<unknown>, E>(
  event: SessionEvent,
  sealId: SealId,
  label: string,
  transition: (review: DoorReview) => Effect.Effect<T, E>,
  after: (out: T["out"] | undefined) => Effect.Effect<void> = nothingAfter
) =>
  Effect.gen(function* tapped() {
    const door = yield* ReviewDoor;
    const recovery = yield* ReviewReconciliation;
    const answers = yield* Deferred.make<typeof AnswerableSchema.Type>();
    const carryover = yield* WriterCarryover;
    const tappedAt = yield* TappedAt;

    /**
     * Owes `event` again to the tap of the Location that heard it, and marks the review owed a reconciliation: its next
     * writer reconciles from the host's record even if that Location's tap never comes back to apply it.
     */
    const owe = carryover.oweReconcile(reviewClaim(sealId)).pipe(
      Effect.andThen(
        Option.match(tappedAt, {
          onNone: () => Effect.void,
          onSome: (location) => oweEvent(location, event),
        })
      )
    );

    const { afterHandled: writing } = yield* door.post(
      sealId,
      BackgroundWrite.make({}),
      transition,
      (exit) =>
        Exit.match(exit, {
          onFailure: (cause) =>
            // Interrupted before it was answered (the activation's close cut it off): it may never have run, so it is
            // owed (applying it again changes nothing if it did).
            Cause.hasInterruptsOnly(cause)
              ? owe
              : (undelivered(cause) ? owe : Effect.void).pipe(
                  Effect.andThen(Deferred.succeed(answers, "write")),
                  Effect.flatMap((tapWaits) =>
                    tapWaits
                      ? Effect.void
                      : Effect.logWarning(
                          `[directorate] ${label}: ${Cause.pretty(cause)}`
                        ).pipe(Effect.andThen(recovery.reconcile(sealId)))
                  )
                ),
          onSuccess: after,
        })
    );

    const ended = yield* Effect.exit(writing).pipe(
      Effect.timeoutOption(HOOK_DEADLINE)
    );

    // The deadline came first: the write is on its way, and a failure later is its own to answer for.
    if (Option.isNone(ended) && (yield* Deferred.succeed(answers, "tap"))) {
      return;
    }

    // The deadline came first, but the write failed in the same moment: its failure is still the tap's.
    const exit = Option.isSome(ended)
      ? ended.value
      : yield* Effect.exit(writing);

    if (Exit.isSuccess(exit)) {
      return exit.value;
    }

    return yield* Cause.hasInterruptsOnly(exit.cause)
      ? Effect.failCause(exit.cause)
      : new TapWriteFailed({
          message: `${label}: ${Cause.pretty(exit.cause)}`,
          seal: sealId,
        });
  });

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

      const act = info ? yield* readHostSessionActivity(host, info) : undefined;

      // A settled session's record was read again after the wait: read its history again too, which ends with that turn
      // unless another began since. An orphaned turn has no end to show, so its history stays the one read first.
      const messages =
        act && isHostSessionIdle(act) ? yield* history(act.session.id) : before;

      // A run that never began has not been orphaned; one that began and will never end has failed.
      if (
        !session ||
        Option.isNone(messages) ||
        !info ||
        !act ||
        isHostSessionRunning(act) ||
        (isHostSessionOrphaned(act) && !act.session.time.busy)
      ) {
        continue;
      }

      const idle = hostSessionIdleAt(act);

      const completed =
        Option.isSome(idle) && isHostOutcomeSucceeded(act.session.outcome);

      const endedAt = Option.isSome(idle) ? idle.value : yield* DateTime.now;

      // The session's last outcome is not proof of how an exact follow-up ended. Read the record and its history again
      // inside the door: an end the run resumed after, or any turn since, no longer settles it.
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
                orphaned: isHostSessionOrphaned(act),
                read: sighted(act.session, messages.value),
              }
            ),
          };
        })
      );
    }
  }
);

/** The host's session events the tap reads: every one a review's runs or the ship loop act on. */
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

/** The host's stream of the session events the Station's tap reads. */
export const subscribeSessionEvents = (host: Plugin.Context) =>
  host.event.subscribe({ types: SessionEventTypeSchema.literals });

/** One of the session events the tap reads, in the order the host emits them. */
export type SessionEvent = Stream.Success<
  ReturnType<typeof subscribeSessionEvents>
>;

const isSessionEventType = Schema.is(SessionEventTypeSchema);

/** Whether one of the host's events is a session event the review and the ship loop act on. */
export const isSessionEvent = (event: HostEvent): event is SessionEvent =>
  isSessionEventType(event.type);

// Running: a child's session is created by the subagent tool before it runs; link it to its launch now, so every later
// event for it finds the review.
const claimChild = Effect.fn("Directorate.claimChild")(function* claimChild(
  event: SessionEvent,
  sessionID: SessionId,
  parentID: SessionId,
  agent: string,
  title: string | undefined
) {
  if (!dispatchableNamed(agent)) {
    return;
  }

  const routing = yield* SessionRouting;
  const origins = yield* LaunchOrigins;
  const store = yield* Records;
  const seal = yield* routing.active(parentID);

  // Reported between launch and link, even if the Liaison has sealed another review since: stop the child, which no
  // review owns now.
  for (const id of yield* origins.launchesBy(parentID)) {
    if (id === seal?.id) {
      continue;
    }

    const reported = yield* store.find(id);

    if (reported?.reportedAt && claimed(reported, sessionID, agent, title)) {
      yield* routing.interrupt(sessionID);

      return;
    }
  }

  if (!seal || seal.ownerSession !== parentID) {
    return;
  }

  // Linked once the seal saved the claim, or if it already held the child; the tap waits at most HOOK_DEADLINE.
  yield* tapWrite(
    event,
    seal.id,
    `could not link ${agent} ${sessionID} to ${seal.id}`,
    ({ seal: s }) => {
      const next = claimed(s, sessionID, agent, title);

      return Effect.succeed({
        out:
          next !== undefined || s.children.some((c) => c.session === sessionID),
        seal: next,
      });
    },
    (linked) => (linked ? routing.hintSession(sessionID, seal.id) : Effect.void)
  );
});

const childEvent = Effect.fn("Directorate.childEvent")(function* childEvent(
  event: SessionEvent,
  sessionID: SessionId,
  change: (s: Seal) => Seal | undefined
) {
  const routing = yield* SessionRouting;

  const id =
    (yield* routing.hintedSeal(sessionID)) ??
    (yield* routing.active(sessionID))?.id;

  if (!id) {
    return;
  }

  // The tap waits at most HOOK_DEADLINE; a write still queued then commits in its turn.
  yield* tapWrite(
    event,
    id,
    `could not update ${sessionID} in ${id}`,
    ({ seal }) => Effect.succeed({ out: undefined, seal: change(seal) })
  );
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

  return childEvent(event, sessionID, (s) => {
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
    "session.created": (event) =>
      event.data.parentID
        ? claimChild(
            event,
            event.data.sessionID,
            event.data.parentID,
            String(event.data.agent ?? ""),
            event.data.title
          )
        : Effect.void,
    // A deleted session works on no review: its process-wide hint goes (the Station prunes its parent hint).
    "session.deleted": ({ data: { sessionID } }) =>
      SessionHints.use((hints) =>
        hints
          .sealHint(sessionID)
          .pipe(
            Effect.flatMap((seal) =>
              seal === undefined
                ? Effect.void
                : hints.dropSealHint(sessionID, seal)
            )
          )
      ),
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
    "session.inbox.cancelled": (event) => {
      const { inboxID, sessionID } = event.data;
      const at = DateTime.makeUnsafe(event.created);

      return childEvent(event, sessionID, (s) =>
        inboxSettled(s, sessionID, inboxID, false, at)
      );
    },
    "session.inbox.delivered": (event) => {
      const { inboxID, sessionID } = event.data;
      const at = DateTime.makeUnsafe(event.created);

      return childEvent(event, sessionID, (s) =>
        inboxSettled(s, sessionID, inboxID, true, at)
      );
    },
    "session.inbox.enqueued": (event) => {
      const { inboxID, item, sessionID } = event.data;

      if (!isUserInput(item) || !mayBeFollowUp(item.payload.text)) {
        return Effect.void;
      }

      const { text } = item.payload;

      return childEvent(event, sessionID, (s) =>
        enqueued(s, sessionID, inboxID, text)
      );
    },
    "session.moved": () => Effect.void,
  })
);

/**
 * The review's share of one session event: done once what the event changed in the review is committed, or its write
 * is queued on the review's Pump and owned by the activation (one that fails later reconciles the review, and one that
 * never reaches it owes the event again, for the next tap to apply). It fails when it is neither:
 * the review could not be found or reached, or its write failed while the tap waited; the Station then marks the
 * review to reconcile from the host's record (`sealsTouched`). Apply events one at a time, in the host's order: a
 * child's session.created must be applied before its terminal events.
 */
export const applySessionEvent = (event: SessionEvent) => forRuns(event);

/** The sessions a host event names: its own, and a new child's parent. */
const decodeNamed = Schema.decodeUnknownOption(
  Schema.Struct({
    data: Schema.Struct({
      parentID: Schema.optional(SessionIdSchema),
      sessionID: SessionIdSchema,
    }),
  })
);

/**
 * The reviews a host event's share may have touched: the review each session it names is bound to, or works on, each
 * once. What the Station marks to reconcile when that share failed.
 */
export const sealsTouched = Effect.fn("Directorate.sealsTouched")(
  function* sealsTouched(event: HostEvent) {
    const routing = yield* SessionRouting;

    const named = Option.match(decodeNamed(event), {
      onNone: () => [],
      onSome: ({ data }) =>
        data.parentID === undefined
          ? [data.sessionID]
          : [data.sessionID, data.parentID],
    });

    const seals = yield* Effect.forEach(
      named,
      (sessionID) =>
        Effect.gen(function* touched() {
          return (
            (yield* routing.hintedSeal(sessionID)) ??
            (yield* routing.active(sessionID))?.id
          );
        }),
      { concurrency: "unbounded" }
    );

    return [...new Set(seals.filter(Predicate.isNotUndefined))];
  }
);
