// Dispatch's host-event side: the review's share of each session event the Station's tap hears, and what OpenCode's
// session records say about the runs a review dispatched.
import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Match, Option, Predicate, Schema } from "effect";
import type { Stream } from "effect";

import { SessionIdSchema } from "../../platform/host-id.ts";
import type { SessionId } from "../../platform/host-id.ts";
import type { HostEvent } from "../../platform/platform.ts";
import { Claims } from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import { Sessions } from "../../seal/seal.ts";
import { halted } from "../../workflow/review/custody.ts";
import { dispatchableNamed } from "../agents/agent.ts";
import { tapWrite } from "./post.ts";
import { EndEvidenceCases } from "./protocol.ts";
import { sessionEvidence } from "./session-evidence.ts";
import type { SessionEvidenceSchema } from "./session-evidence.ts";
import { claimed, enqueued, finishedFrom, inboxSettled } from "./settlement.ts";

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

  // Linked once the seal saved the claim, or if it already held the child; the tap waits at most HOOK_DEADLINE.
  yield* tapWrite(
    sessions,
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
    (linked) => (linked ? sessions.bind(sessionID, seal.id) : Effect.void)
  );
});

const childEvent = Effect.fn("Directorate.childEvent")(function* childEvent(
  event: SessionEvent,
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

  // The tap waits at most HOOK_DEADLINE; a write still queued then commits in its turn.
  yield* tapWrite(
    sessions,
    event,
    id,
    `could not update ${sessionID} in ${id}`,
    ({ seal }) => Effect.succeed({ out: undefined, seal: change(seal) })
  );
});

// A deleted session works on no review: its process-wide hint goes (the Station prunes its parent hint).
const forgetDeletedSession = (sessionID: SessionId) =>
  Claims.use((claims) =>
    claims
      .sealHint(sessionID)
      .pipe(
        Effect.flatMap((seal) =>
          seal === undefined
            ? Effect.void
            : claims.dropSealHint(sessionID, seal)
        )
      )
  );

/**
 * The review's share of one session event: done once what the event changed in the review is committed, or its write
 * is queued on the review's Pump and owned by the activation (one that fails later reconciles the review, and one that
 * never reaches it owes the event again, for the next tap to apply). It fails when it is neither:
 * the review could not be found or reached, or its write failed while the tap waited; the Station then marks the
 * review to reconcile from the host's record (`sealsTouched`). Apply events one at a time, in the host's order: a
 * child's session.created must be applied before its terminal events.
 */
export const applySessionEvent = (event: SessionEvent) => {
  const { sessionID } = event.data;

  const apply = Match.type<typeof SessionEvidenceSchema.Type>().pipe(
    Match.discriminatorsExhaustive("_tag")({
      Cancelled: ({ at, inbox }) =>
        childEvent(event, sessionID, (seal) =>
          inboxSettled(seal, sessionID, inbox, false, at)
        ),
      ChildCreated: ({ agent, parent, title }) =>
        claimChild(event, sessionID, parent, agent, title),
      Deleted: () => forgetDeletedSession(sessionID),
      Delivered: ({ at, inbox }) =>
        childEvent(event, sessionID, (seal) =>
          inboxSettled(seal, sessionID, inbox, true, at)
        ),
      Enqueued: ({ inbox, text }) =>
        childEvent(event, sessionID, (seal) =>
          enqueued(seal, sessionID, inbox, text)
        ),
      ExecutionEnded: ({ at, status }) =>
        childEvent(event, sessionID, (seal) =>
          finishedFrom(
            seal,
            sessionID,
            EndEvidenceCases.Execution.make({ endedAt: at, status })
          )
        ),
      Idle: ({ at }) =>
        childEvent(event, sessionID, (seal) =>
          finishedFrom(
            seal,
            sessionID,
            EndEvidenceCases.Idle.make({ endedAt: at, status: "completed" })
          )
        ),
      Ignored: () => Effect.void,
      UserStopped: ({ at }) =>
        childEvent(event, sessionID, (seal) => {
          const settled = finishedFrom(
            seal,
            sessionID,
            EndEvidenceCases.Execution.make({ endedAt: at, status: "failed" })
          );

          return seal.ownerSession === sessionID && !seal.halted
            ? halted(settled ?? seal)
            : settled;
        }),
    })
  );

  return apply(sessionEvidence(event));
};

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
    const sessions = yield* Sessions;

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
            (yield* sessions.boundTo(sessionID)) ??
            (yield* sessions.active(sessionID))?.id
          );
        }),
      { concurrency: "unbounded" }
    );

    return [...new Set(seals.filter(Predicate.isNotUndefined))];
  }
);
