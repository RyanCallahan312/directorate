// A controlled OpenCode host for Dispatch's property suite: tool hooks, one ordered event bus served an event per pull,
// session records and histories, and a barrier that holds the recovery sweep between its host read and its write.
// Each property evaluation builds a fresh host, state directory, and plugin instance; a reload keeps the host and the
// state directory and builds a new instance over them, as OpenCode does.
import type { Plugin } from "@opencode/plugin/effect";
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";

import {
  registerDispatch,
  settleChildren,
} from "../src/feature/dispatch/dispatch.ts";
import { platformLayer } from "../src/index.ts";
import { Host } from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import type { SealId } from "../src/seal/seal-id.ts";
import { sealLayer, Sessions } from "../src/seal/seal.ts";

/** How the host records a settled turn. */
export type Outcome = "succeeded" | "failed" | "interrupted";

/** One entry of a session's history: a promoted input, or the marker a settled turn leaves. */
export type HistoryEntry =
  | {
      readonly at: number;
      readonly id: string;
      readonly kind: "input";
      readonly text: string;
    }
  | {
      readonly at: number;
      readonly id: string;
      readonly kind: "turn";
      readonly outcome: Outcome;
    };

/** What the host knows of a session: when it last became busy and idle, how its last turn ended, and its history. */
export interface SessionRecord {
  agent: string;
  busy?: number;
  history: HistoryEntry[];
  idle?: number;
  outcome?: Outcome;
  parent?: string;
}

/** A session the host is executing right now: busy, and not idle since. */
export const executing = (record: SessionRecord) =>
  record.busy !== undefined &&
  (record.idle === undefined || record.busy >= record.idle);

/** What a host read returned to the recovery sweep, and at which step of the trace it was made. */
export interface RecoveryRead {
  readonly kind: "get" | "context";
  readonly moment: number;
  readonly record: SessionRecord;
  readonly session: string;
}

interface BusEvent {
  readonly created: number;
  readonly data: Payload;
  readonly type: string;
}

/** A hook event or event payload, as the host hands it over. */
type Payload = Readonly<Record<string, Schema.Json>>;

type HookHandler = (event: Payload) => Effect.Effect<void>;

const SessionNotFound = Schema.TaggedStruct("Session.NotFoundError", {
  sessionID: Schema.String,
});

/** The host's clock, which is the test clock, in milliseconds. */
export const now = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

const snapshot = (record: SessionRecord): SessionRecord => ({
  ...record,
  history: [...record.history],
});

const time = (at: number | undefined) =>
  at === undefined ? undefined : DateTime.makeUnsafe(at);

/** The host's state: it outlives plugin reloads, and only the test changes it. */
export const makeHost = Effect.gen(function* makeHost() {
  const sessions = new Map<string, SessionRecord>();
  const entries = new Map<string, Map<string, string>>();
  const hooks = new Map<string, HookHandler>();
  /** The recovery sweep's reads, while a sweep is being recorded. */
  const reads: RecoveryRead[] = [];
  /** Each recovery `wait` on a session that is executing, which only the timeout ends. */
  const waits = yield* Queue.unbounded<string>();

  const state = {
    /** Hold the next session read until released: the recovery sweep's first host read. */
    barrier: Option.none<{
      readonly reading: Deferred.Deferred<true>;
      readonly release: Deferred.Deferred<true>;
    }>(),
    /** The barrier holds a read: reads made now are the overlapping live commands', not the sweep's. */
    holding: false,
    /** The step the trace is at, stamped on each recovery read. */
    moment: 0,
    recording: false,
  };

  let bus = yield* Queue.unbounded<{
    event: BusEvent;
    handled: Deferred.Deferred<true>;
  }>();

  const record = (session: string) => {
    const found = sessions.get(session);

    if (!found) {
      throw new Error(`the host has no session ${session}`);
    }

    return found;
  };

  const log = (kind: RecoveryRead["kind"], session: string) => {
    if (state.recording && !state.holding) {
      reads.push({
        kind,
        moment: state.moment,
        record: snapshot(record(session)),
        session,
      });
    }
  };

  const info = (sessionID: string) => {
    const r = record(sessionID);

    return {
      agent: r.agent,
      id: sessionID,
      location: { directory: "/test" },
      ...(r.outcome && { outcome: r.outcome }),
      parentID: r.parent,
      time: { busy: time(r.busy), idle: time(r.idle) },
    };
  };

  const ctx = {
    event: {
      subscribe: () => {
        const current = Ref.makeUnsafe(Option.none<Deferred.Deferred<true>>());
        const queue = bus;

        // The consumer asking for the next event means it finished the previous one.
        return Stream.fromEffectRepeat(
          Effect.gen(function* next() {
            const previous = yield* Ref.get(current);

            if (Option.isSome(previous)) {
              yield* Deferred.succeed(previous.value, true);
            }

            const item = yield* Queue.take(queue);
            yield* Ref.set(current, Option.some(item.handled));

            return item.event;
          })
        );
      },
    },
    session: {
      context: ({ sessionID }: { sessionID: string }) =>
        Effect.sync(() => {
          log("context", sessionID);

          return record(sessionID).history.map((entry) =>
            entry.kind === "input"
              ? {
                  id: entry.id,
                  text: entry.text,
                  time: { created: DateTime.makeUnsafe(entry.at) },
                  type: "user",
                }
              : {
                  id: entry.id,
                  outcome: entry.outcome,
                  time: { created: DateTime.makeUnsafe(entry.at) },
                  type: "idle",
                }
          );
        }),
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.gen(function* get() {
          if (!sessions.has(sessionID)) {
            return yield* Effect.fail(SessionNotFound.make({ sessionID }));
          }

          const found = info(sessionID);
          const held = state.barrier;

          if (Option.isSome(held) && state.recording) {
            log("get", sessionID);
            state.barrier = Option.none();
            state.holding = true;
            yield* Deferred.succeed(held.value.reading, true);
            yield* Deferred.await(held.value.release);

            return found;
          }

          log("get", sessionID);

          return found;
        }),
      instructions: {
        entry: {
          list: ({ sessionID }: { sessionID: string }) =>
            Effect.sync(() =>
              [...(entries.get(sessionID) ?? [])].map(([key, value]) => ({
                key,
                value,
              }))
            ),
          put: ({
            key,
            sessionID,
            value,
          }: {
            key: string;
            sessionID: string;
            value: string;
          }) =>
            Effect.sync(() => {
              const map = entries.get(sessionID) ?? new Map<string, string>();
              entries.set(sessionID, map);
              map.set(key, value);
            }),
          remove: ({ key, sessionID }: { key: string; sessionID: string }) =>
            Effect.sync(() => {
              entries.get(sessionID)?.delete(key);
            }),
        },
      },
      interrupt: () => Effect.void,
      // Returns at once unless the session is executing; then only the caller's timeout ends it.
      wait: ({ sessionID }: { sessionID: string }) =>
        Effect.suspend(() =>
          executing(record(sessionID))
            ? Queue.offer(waits, sessionID).pipe(Effect.andThen(Effect.never))
            : Effect.void
        ),
    },
    tool: {
      hook: (name: string, handler: HookHandler) =>
        Effect.sync(() => {
          hooks.set(name, handler);
        }),
    },
  };

  // SAFETY: dispatch, Sessions, and the recovery sweep touch only the host domains above.
  const host = Object.assign(Object.create(null) as Plugin.Context, ctx);

  return {
    /** Resolves once the plugin's consumer has handled the event, stamped with the host's (test) clock. */
    emit: (type: string, data: Payload) =>
      Effect.gen(function* emit() {
        const handled = yield* Deferred.make<true>();
        const created = yield* now;
        yield* Queue.offer(bus, { event: { created, data, type }, handled });
        yield* Deferred.await(handled);
      }),
    entries,
    /** Runs a registered tool hook to completion. */
    hook: (name: string, event: Payload) =>
      Effect.suspend(() => {
        const handler = hooks.get(name);

        return handler ? handler(event) : Effect.die(`no ${name} hook`);
      }),
    host,
    reads,
    /** A new event bus for a new plugin instance: the old consumer is gone with its scope. */
    rebus: Effect.gen(function* rebus() {
      bus = yield* Queue.unbounded<{
        event: BusEvent;
        handled: Deferred.Deferred<true>;
      }>();
    }),
    record,
    sessions,
    state,
    waits,
  };
});

export type FakeHost = Effect.Success<typeof makeHost>;

/** One plugin instance over `host` and the state directory: its services, and the scope a reload closes. */
export const loadPlugin = Effect.fnUntraced(function* loadPlugin(
  fake: FakeHost,
  stateDir: string
) {
  const scope = yield* Scope.make();
  yield* fake.rebus;

  const services = yield* Layer.buildWithScope(
    sealLayer.pipe(
      Layer.provideMerge(Layer.succeed(Host, fake.host)),
      Layer.provideMerge(platformLayer),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
        )
      )
    ),
    scope
  );

  yield* registerDispatch(() => Effect.void).pipe(
    Effect.provide(services),
    Scope.provide(scope)
  );

  return {
    /** Ends this instance, as a plugin reload does: its consumer stops and its memory goes. */
    close: Scope.close(scope, Exit.void),
    /** The saved seal, as storage holds it now. */
    load: (seal: SealId) =>
      Effect.flatMap(Effect.service(Records), (store) => store.load(seal)).pipe(
        Effect.provide(services)
      ),
    /** Runs `effect` with this instance's services. */
    provide: <A, E>(effect: Effect.Effect<A, E, Records | Sessions | Host>) =>
      effect.pipe(Effect.provide(services)),
    /** Records the review on the Liaison's session, as sealing does. */
    record: (
      session: Parameters<Sessions["Service"]["record"]>[0],
      seal: SealId
    ) =>
      Effect.gen(function* recordSeal() {
        const sessions = yield* Sessions;
        const store = yield* Records;
        yield* sessions.record(session, yield* store.load(seal));
      }).pipe(Effect.provide(services)),
    /** The watchdog's recovery sweep over the seal as storage holds it now, forked. */
    recover: (seal: SealId) =>
      Effect.flatMap(Effect.service(Records), (store) => store.load(seal)).pipe(
        Effect.flatMap(settleChildren),
        Effect.provide(services),
        Effect.forkChild
      ),
  };
});

export type PluginInstance = Effect.Success<ReturnType<typeof loadPlugin>>;

/**
 * Runs a forked recovery sweep to its end. A sweep that waits on an executing session times out on the test clock: move
 * it on by the sweep's own timeout whenever the host reports such a wait.
 */
export const finishRecovery = <A, E>(
  fake: FakeHost,
  fiber: Fiber.Fiber<A, E>
): Effect.Effect<Exit.Exit<A, E>> =>
  Effect.raceFirst(
    Effect.asSome(Fiber.await(fiber)),
    Queue.take(fake.waits).pipe(Effect.as(Option.none<Exit.Exit<A, E>>()))
  ).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () =>
          TestClock.adjust("250 millis").pipe(
            Effect.andThen(Effect.suspend(() => finishRecovery(fake, fiber)))
          ),
        onSome: Effect.succeed,
      })
    )
  );
