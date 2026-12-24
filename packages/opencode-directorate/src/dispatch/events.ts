import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Match, Schema, Stream } from "effect";

import { dispatchableNamed } from "#agents/agent.ts";
import { LaunchOrigins } from "#dispatch/ports.ts";
import { tapWrite } from "#dispatch/post.ts";
import { EndEvidenceCases } from "#dispatch/protocol.ts";
import { sessionEvidence } from "#dispatch/session-evidence.ts";
import type { SessionEvidenceSchema } from "#dispatch/session-evidence.ts";
import {
  claimed,
  enqueued,
  finishedFrom,
  inboxSettled,
} from "#dispatch/settlement.ts";
import type { SessionId } from "#platform/host-id.ts";
import { hostCallFailed, SessionHints } from "#platform/platform.ts";
import type { HostEvent } from "#platform/platform.ts";
import { Records } from "#records/records.ts";
import { halted } from "#review/custody.ts";
import type { Seal } from "#seal/record.ts";
import { ReviewDoor, SessionRouting } from "#seal/seal.ts";

const SessionEventTypeSchema = Schema.Literals([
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

export const subscribeSessionEvents = (host: Plugin.Context) =>
  host.event.subscribe({ types: SessionEventTypeSchema.literals });

export type SessionEvent = Stream.Success<
  ReturnType<typeof subscribeSessionEvents>
>;

const isSessionEventType = Schema.is(SessionEventTypeSchema);

export const isSessionEvent = (event: HostEvent): event is SessionEvent =>
  isSessionEventType(event.type);

export const subscribeStationEvents = (host: Plugin.Context) =>
  Stream.mapError(
    host.event.subscribe({
      types: [...SessionEventTypeSchema.literals, "location.shutdown"],
    }),
    hostCallFailed("subscribing to station events")
  ).pipe(Stream.withSpan("Directorate.subscribeStationEvents"));

export const onSessionEvent =
  <E, R>(apply: (event: SessionEvent) => Effect.Effect<void, E, R>) =>
  (event: HostEvent) =>
    isSessionEvent(event) ? apply(event) : Effect.void;

const claimChild = Effect.fn("Directorate.claimChild")(function* claimChild(
  sessionID: SessionId,
  parentID: SessionId,
  agent: string,
  title: string | undefined
) {
  if (!dispatchableNamed(agent)) {
    return;
  }

  const routing = yield* SessionRouting;
  const store = yield* Records;
  const origins = yield* LaunchOrigins;
  const seal = yield* routing.active(parentID);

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

  const { post } = yield* ReviewDoor;
  yield* tapWrite(
    { post },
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
    (linked) =>
      linked === true ? routing.hintSession(sessionID, seal.id) : Effect.void
  );
});

const reviewForSession = Effect.fnUntraced(function* reviewForSession(
  routing: SessionRouting["Service"],
  session: SessionId
) {
  return (
    (yield* routing.hintedSeal(session)) ?? (yield* routing.active(session))?.id
  );
});

const childEvent = Effect.fn("Directorate.childEvent")(function* childEvent(
  event: SessionEvent,
  change: (seal: Seal, sessionID: SessionId) => Seal | undefined
) {
  const { sessionID } = event.data;
  const routing = yield* SessionRouting;

  const id = yield* reviewForSession(routing, sessionID);

  if (!id) {
    return;
  }

  const { post } = yield* ReviewDoor;
  yield* tapWrite(
    { post },
    id,
    `could not update ${sessionID} in ${id}`,
    ({ seal }) =>
      Effect.succeed({ out: undefined, seal: change(seal, sessionID) })
  );
});

const forgetDeletedSession = (sessionID: SessionId) =>
  SessionHints.use((hints) =>
    hints
      .sealHint(sessionID)
      .pipe(
        Effect.flatMap((seal) =>
          seal === undefined ? Effect.void : hints.dropSealHint(sessionID, seal)
        )
      )
  );

export const applySessionEvent = (event: SessionEvent) => {
  const apply = Match.type<typeof SessionEvidenceSchema.Type>().pipe(
    Match.discriminatorsExhaustive("_tag")({
      Cancelled: ({ at, inbox }) =>
        childEvent(event, (seal, sessionID) =>
          inboxSettled(seal, sessionID, inbox, false, at)
        ),
      ChildCreated: ({ agent, parent, title }) =>
        claimChild(event.data.sessionID, parent, agent, title),
      Deleted: () => forgetDeletedSession(event.data.sessionID),
      Delivered: ({ at, inbox }) =>
        childEvent(event, (seal, sessionID) =>
          inboxSettled(seal, sessionID, inbox, true, at)
        ),
      Enqueued: ({ inbox, text }) =>
        childEvent(event, (seal, sessionID) =>
          enqueued(seal, sessionID, inbox, text)
        ),
      ExecutionEnded: ({ at, status }) =>
        childEvent(event, (seal, sessionID) =>
          finishedFrom(
            seal,
            sessionID,
            EndEvidenceCases.Execution.make({ endedAt: at, status })
          )
        ),
      Idle: ({ at }) =>
        childEvent(event, (seal, sessionID) =>
          finishedFrom(
            seal,
            sessionID,
            EndEvidenceCases.Idle.make({ endedAt: at, status: "completed" })
          )
        ),
      Ignored: () => Effect.void,
      UserStopped: ({ at }) =>
        childEvent(event, (seal, sessionID) => {
          const settled = finishedFrom(
            seal,
            sessionID,
            EndEvidenceCases.Execution.make({ endedAt: at, status: "failed" })
          );

          return seal.ownerSession === sessionID && !(seal.halted === true)
            ? halted(settled ?? seal)
            : settled;
        }),
    })
  );

  return apply(sessionEvidence(event));
};
