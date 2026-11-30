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

const ActivityStateSchema = Schema.Literals(["idle", "running", "orphaned"]);

const [IdleState, RunningState, OrphanedState] = ActivityStateSchema.members;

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

export const activity = Effect.fnUntraced(function* activity(
  host: Plugin.Context,
  session: Session.Info
) {
  const { activity: observed, session: record } =
    yield* readHostSessionActivity(host, session);

  return HostActivitySchema.match(observed, {
    HostIdle: ({ end }) => ({
      at: DateTime.toEpochMillis(end),
      session: record,
      state: IdleState.make("idle"),
    }),
    HostOrphaned: () => ({
      session: record,
      state: OrphanedState.make("orphaned"),
    }),
    HostRunning: () => ({
      session: record,
      state: RunningState.make("running"),
    }),
  });
});

export type Activity = Effect.Success<ReturnType<typeof activity>>;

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

export const idleAt = Match.type<Activity>().pipe(
  Match.when({ state: "idle" }, (act) => act.at),
  Match.option
);

export const isHostOutcomeSucceeded = Schema.is(Schema.Literal("succeeded"));

export const isSucceeded = isHostOutcomeSucceeded;

export const isHostOutcomeFailed = Schema.is(Schema.Literal("failed"));

export const isFailed = isHostOutcomeFailed;

export const isHostOutcomeInterrupted = Schema.is(
  Schema.Literal("interrupted")
);

export const isInterrupted = isHostOutcomeInterrupted;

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

export const turns = hostIdleMessages;

export const hostMessageCreatedAt = (message: SessionMessage.Info) =>
  message.time.created;

export const createdAt = (message: SessionMessage.Info) =>
  DateTime.toEpochMillis(hostMessageCreatedAt(message));
