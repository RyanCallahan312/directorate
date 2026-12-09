import type { Plugin } from "@opencode/plugin/effect";
import type { Location } from "@opencode/schema/location";
import type { Session } from "@opencode/schema/session";
import type { SessionMessage } from "@opencode/schema/session-message";
import { DateTime, Duration, Effect, Match, Option, Schema } from "effect";

import { asSessionId, SessionIdSchema } from "#platform/host-id.ts";
import { beforeHookDeadline } from "#platform/host/hook-deadline.ts";
import { adaptHostCall } from "#platform/host/services.ts";

export const HostLocationKeySchema = Schema.String.pipe(
  Schema.brand("HostLocationKey")
);

export type HostLocationKey = typeof HostLocationKeySchema.Type;

export const hostLocationKey = (ref: Location.Ref) =>
  HostLocationKeySchema.make(
    JSON.stringify([ref.directory, ref.workspaceID ?? ""])
  );

const timeOf = (time: DateTime.Utc | undefined) =>
  time && DateTime.toEpochMillis(time);

export const HostActivitySchema = Schema.TaggedUnion({
  HostIdle: { end: Schema.DateTimeUtc },
  HostOrphaned: {},
  HostRunning: {},
});

const HOST_QUIET_PROBE = Duration.millis(250);

const classifyQuietSession = (
  previous: DateTime.Utc | undefined,
  fresh: Session.Info
) => {
  const end = fresh.time.idle;
  const ended = timeOf(end);
  const started = timeOf(fresh.time.busy);
  const sameStart = started === timeOf(previous);

  if (
    end !== undefined &&
    (started === undefined ||
      (ended !== undefined && started < ended) ||
      (started === ended && sameStart))
  ) {
    return HostActivitySchema.cases.HostIdle.make({ end });
  }

  return sameStart
    ? HostActivitySchema.cases.HostOrphaned.make({})
    : HostActivitySchema.cases.HostRunning.make({});
};

const waitForQuiet = (host: Plugin.Context, sessionID: Session.ID) =>
  adaptHostCall("waiting for session activity")(
    host.session.wait.bind(host.session),
    { sessionID }
  ).pipe(
    Effect.timeoutOption(HOST_QUIET_PROBE),
    Effect.orElseSucceed(Option.none)
  );

const readSession = (host: Plugin.Context, sessionID: Session.ID) =>
  adaptHostCall("reading session activity")(
    host.session.get.bind(host.session),
    { sessionID }
  );

export const readHostSessionActivity = Effect.fnUntraced(
  function* readHostSessionActivity(
    host: Plugin.Context,
    session: Session.Info
  ) {
    const previous = session.time.busy;

    const quiet = yield* waitForQuiet(host, session.id);

    if (Option.isNone(quiet)) {
      return {
        activity: HostActivitySchema.cases.HostRunning.make({}),
        session,
      };
    }

    const fresh = yield* readSession(host, session.id);

    return { activity: classifyQuietSession(previous, fresh), session: fresh };
  }
);

const HostEndOutcomeSchema = Schema.Literals(["succeeded", "failed"]);

const isHostEndOutcome = Schema.is(HostEndOutcomeSchema);

/** The host's record of a session's last execution: started at `startedAt`, ended at `endedAt` as `outcome`. */
export class HostExecutionEnd extends Schema.Class<
  HostExecutionEnd,
  { readonly brand: unique symbol }
>("directorate/HostExecutionEnd")({
  endedAt: Schema.DateTimeUtc,
  outcome: HostEndOutcomeSchema,
  parent: Schema.optional(SessionIdSchema),
  startedAt: Schema.DateTimeUtc,
}) {
  get succeeded() {
    return isHostOutcomeSucceeded(this.outcome);
  }
}

// Invariant: a start may share the millisecond of the previous end, so only an end strictly after the last start
// shows the session at rest; an interrupted execution may resume after a restart and is never an end here.
export const hostExecutionEnd = (session: Session.Info) => {
  const { busy, idle } = session.time;
  const { outcome } = session;

  return busy !== undefined &&
    idle !== undefined &&
    isHostEndOutcome(outcome) &&
    DateTime.isLessThan(busy, idle)
    ? Option.some(
        HostExecutionEnd.make({
          endedAt: idle,
          outcome,
          parent: Option.getOrUndefined(asSessionId(session.parentID)),
          startedAt: busy,
        })
      )
    : Option.none<HostExecutionEnd>();
};

/** The session's settled execution as the host records it, read within the hook deadline; none if unreadable. */
export const readHostExecutionEnd = (
  host: Plugin.Context,
  sessionID: Session.ID
) =>
  readSession(host, sessionID).pipe(
    Effect.map(hostExecutionEnd),
    beforeHookDeadline(`the record of ${sessionID}`),
    Effect.orElseSucceed(() => Option.none<HostExecutionEnd>())
  );

export type HostSessionActivity = Effect.Success<
  ReturnType<typeof readHostSessionActivity>
>;

const isRunningActivity = HostActivitySchema.isAnyOf(["HostRunning"]);

const isOrphanedActivity = HostActivitySchema.isAnyOf(["HostOrphaned"]);

const isIdleActivity = HostActivitySchema.isAnyOf(["HostIdle"]);

export const isHostSessionIdle = (read: HostSessionActivity) =>
  isIdleActivity(read.activity);

export const isHostSessionRunning = (read: HostSessionActivity) =>
  isRunningActivity(read.activity);

export const isHostSessionOrphaned = (read: HostSessionActivity) =>
  isOrphanedActivity(read.activity);

export const hostSessionIdleAt = ({
  activity: observed,
}: HostSessionActivity) =>
  HostActivitySchema.match(observed, {
    HostIdle: ({ end }) => Option.some(end),
    HostOrphaned: () => Option.none(),
    HostRunning: () => Option.none(),
  });

export const isHostOutcomeSucceeded = Schema.is(Schema.Literal("succeeded"));

export const isHostOutcomeFailed = Schema.is(Schema.Literal("failed"));

export const isHostOutcomeInterrupted = Schema.is(
  Schema.Literal("interrupted")
);

export const isShutdown = Schema.is(Schema.Literal("shutdown"));

export const isUserStop = Schema.is(Schema.Literal("user"));

export const isUserInput = Schema.is(
  Schema.Struct({ type: Schema.Literal("user") })
);

export const isSynthetic = Schema.is(
  Schema.Struct({ type: Schema.Literal("synthetic") })
);

const idleMessage = Match.type<SessionMessage.Info>().pipe(
  Match.when({ type: "idle" }, (message) => [message]),
  Match.orElse(() => [])
);

export const hostIdleMessages = (messages: readonly SessionMessage.Info[]) =>
  messages.flatMap(idleMessage);

export const hostMessageCreatedAt = (message: SessionMessage.Info) =>
  message.time.created;
