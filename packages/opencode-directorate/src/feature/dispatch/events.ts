import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Match, Option, Predicate, Schema } from "effect";
import type { Stream } from "effect";

import { ignore } from "../../platform/error.ts";
import { SessionIdSchema } from "../../platform/host-id.ts";
import type { SessionId } from "../../platform/host-id.ts";
import { SessionHints } from "../../platform/platform.ts";
import type { HostEvent } from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import {
  LaunchOrigins,
  ReviewDoor,
  ReviewReconciliation,
  SessionRouting,
} from "../../seal/seal.ts";
import { halted } from "../../workflow/review/custody.ts";
import { dispatchableNamed } from "../agents/agent.ts";
import { tapWrite } from "./post.ts";
import { EndEvidenceCases } from "./protocol.ts";
import { sessionEvidence } from "./session-evidence.ts";
import type { SessionEvidenceSchema } from "./session-evidence.ts";
import { claimed, enqueued, finishedFrom, inboxSettled } from "./settlement.ts";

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

export const subscribeSessionEvents = (host: Plugin.Context) =>
  host.event.subscribe({ types: SessionEventTypeSchema.literals });

export type SessionEvent = Stream.Success<
  ReturnType<typeof subscribeSessionEvents>
>;

const isSessionEventType = Schema.is(SessionEventTypeSchema);

export const isSessionEvent = (event: HostEvent): event is SessionEvent =>
  isSessionEventType(event.type);

export const subscribeStationEvents = (host: Plugin.Context) =>
  host.event.subscribe({
    types: [...SessionEventTypeSchema.literals, "location.shutdown"],
  });

export const onSessionEvent =
  <E, R>(apply: (event: SessionEvent) => Effect.Effect<void, E, R>) =>
  (event: HostEvent) =>
    isSessionEvent(event) ? apply(event) : Effect.void;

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
  const { reconcile } = yield* ReviewReconciliation;

  yield* tapWrite(
    { post, reconcile },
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

const reviewForSession = (
  routing: SessionRouting["Service"],
  session: SessionId
) =>
  Effect.gen(function* findReview() {
    return (
      (yield* routing.hintedSeal(session)) ??
      (yield* routing.active(session))?.id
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
  const { reconcile } = yield* ReviewReconciliation;

  yield* tapWrite(
    { post, reconcile },
    event,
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
        claimChild(event, event.data.sessionID, parent, agent, title),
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

          return seal.ownerSession === sessionID && !seal.halted
            ? halted(settled ?? seal)
            : settled;
        }),
    })
  );

  return apply(sessionEvidence(event));
};

const decodeNamed = Schema.decodeUnknownOption(
  Schema.Struct({
    data: Schema.Struct({
      parentID: Schema.optional(SessionIdSchema),
      sessionID: SessionIdSchema,
    }),
  })
);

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
      (sessionID) => reviewForSession(routing, sessionID),
      { concurrency: "unbounded" }
    );

    return [...new Set(seals.filter(Predicate.isNotUndefined))];
  }
);

export const reconcileTouchedReviews = (
  event: HostEvent,
  routing: SessionRouting["Service"],
  recovery: ReviewReconciliation["Service"]
) =>
  sealsTouched(event).pipe(
    Effect.flatMap((seals) =>
      Effect.forEach(seals, recovery.reconcile, { discard: true })
    ),
    Effect.provideService(SessionRouting, routing),
    ignore("could not mark a review to reconcile", "Warn")
  );
