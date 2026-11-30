// What recovery after a reload or restart reads from the host's own record, never from the model's reply.
import type { Plugin } from "@opencode/plugin/effect";
import type { Location } from "@opencode/schema/location";
import type { Session } from "@opencode/schema/session";
import type { SessionMessage } from "@opencode/schema/session-message";
import { DateTime, Duration, Effect, Match, Option, Schema } from "effect";

export const HostLocationKeySchema = Schema.String.pipe(
  Schema.brand("HostLocationKey")
);

export type HostLocationKey = typeof HostLocationKeySchema.Type;

export const hostLocationKey = (ref: Location.Ref) =>
  HostLocationKeySchema.make(
    JSON.stringify([ref.directory, ref.workspaceID ?? ""])
  );

export const locationKey = hostLocationKey;

const timeOf = (time: DateTime.Utc | undefined) =>
  time && DateTime.toEpochMillis(time);

/** What `activity` finds a session doing: settled, executing in this process, or left mid-turn by a restart. */
const ActivityStateSchema = Schema.Literals(["idle", "running", "orphaned"]);

// Each state on its own, so `activity`'s results keep `state` as their discriminant.
const [IdleState, RunningState, OrphanedState] = ActivityStateSchema.members;

/**
 * Whether the session is executing, settled, or was left mid-turn. The host's times cannot say on their own: they are
 * milliseconds, a shutdown or kill records no end, and each end lands past the previous one even within a millisecond,
 * so a turn that began in the millisecond two others ended looks older than they do. Ask first whether this process is
 * executing the session, then read its record again. A start with no end and no execution here is a turn the restart
 * orphaned.
 */
export const activity = Effect.fnUntraced(function* activity(
  host: Plugin.Context,
  session: Session.Info
) {
  const busy = timeOf(session.time.busy);

  // Returns at once unless an execution is running here.
  const quiet = yield* host.session
    .wait({ sessionID: session.id })
    .pipe(
      Effect.timeoutOption("250 millis"),
      Effect.orElseSucceed(Option.none)
    );

  if (Option.isNone(quiet)) {
    return { session, state: RunningState.make("running") };
  }

  // An execution may have settled since `session` was read, or during the wait. Use its new outcome, not the snapshot.
  const fresh = yield* host.session.get({ sessionID: session.id });
  const ended = timeOf(fresh.time.idle);
  const started = timeOf(fresh.time.busy);

  if (
    ended !== undefined &&
    (started === undefined ||
      started < ended ||
      (started === ended && started === busy))
  ) {
    return {
      at: ended,
      session: fresh,
      state: IdleState.make("idle"),
    };
  }

  return {
    session: fresh,
    state:
      started === busy
        ? OrphanedState.make("orphaned")
        : RunningState.make("running"),
  };
});

export type Activity = Effect.Success<ReturnType<typeof activity>>;

const HostActivitySchema = Schema.TaggedUnion({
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

export const readHostSessionActivity = Effect.fnUntraced(
  function* readHostSessionActivity(
    host: Plugin.Context,
    session: Session.Info
  ) {
    const previous = session.time.busy;

    const quiet = yield* host.session
      .wait({ sessionID: session.id })
      .pipe(
        Effect.timeoutOption(HOST_QUIET_PROBE),
        Effect.orElseSucceed(Option.none)
      );

    if (Option.isNone(quiet)) {
      return {
        activity: HostActivitySchema.cases.HostRunning.make({}),
        session,
      };
    }

    const fresh = yield* host.session.get({ sessionID: session.id });

    return { activity: classifyQuietSession(previous, fresh), session: fresh };
  }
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

export const isIdle = Schema.is(ActivityStateSchema.pick(["idle"]));

export const isRunning = Schema.is(ActivityStateSchema.pick(["running"]));

export const isOrphaned = Schema.is(ActivityStateSchema.pick(["orphaned"]));

/** When a settled session went idle, in the host's milliseconds; none while it runs or once orphaned. */
export const idleAt = Match.type<Activity>().pipe(
  Match.when({ state: "idle" }, (act) => act.at),
  Match.option
);

/** The host's outcome of a session or turn that succeeded. */
export const isHostOutcomeSucceeded = Schema.is(Schema.Literal("succeeded"));

export const isSucceeded = isHostOutcomeSucceeded;

/** The host's outcome of a turn that failed. */
export const isHostOutcomeFailed = Schema.is(Schema.Literal("failed"));

export const isFailed = isHostOutcomeFailed;

/** The host's outcome of a session or turn that was interrupted. */
export const isHostOutcomeInterrupted = Schema.is(
  Schema.Literal("interrupted")
);

export const isInterrupted = isHostOutcomeInterrupted;

/** An interruption at shutdown: OpenCode restores the executions it suspended then. */
export const isShutdown = Schema.is(Schema.Literal("shutdown"));

/** An interruption by the user, who stopped the execution. */
export const isUserStop = Schema.is(Schema.Literal("user"));

/** A message or inbox item the user (or an inbox delivery) sent. */
export const isUserInput = Schema.is(
  Schema.Struct({ type: Schema.Literal("user") })
);

/** A message or inbox item the host or a plugin added on its own: a completion notice, a marker, a wake. */
export const isSynthetic = Schema.is(
  Schema.Struct({ type: Schema.Literal("synthetic") })
);

/** The message, if it marks a turn's end. */
const idleMessage = Match.type<SessionMessage.Info>().pipe(
  Match.when({ type: "idle" }, (message) => [message]),
  Match.orElse(() => [])
);

/** How each turn that settled in these messages ended, oldest first. A shutdown is not a turn's end. */
export const hostIdleMessages = (messages: readonly SessionMessage.Info[]) =>
  messages.flatMap(idleMessage);

export const turns = hostIdleMessages;

export const hostMessageCreatedAt = (message: SessionMessage.Info) =>
  message.time.created;

export const createdAt = (message: SessionMessage.Info) =>
  DateTime.toEpochMillis(hostMessageCreatedAt(message));
