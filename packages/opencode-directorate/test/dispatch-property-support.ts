// A controlled OpenCode host for Dispatch's property suite, assembled from the shared fake host's pieces (`blackbox/`):
// tool hooks, one ordered event bus served an event per pull, session and instruction doubles over the host's own
// session records and histories, and a barrier that holds the recovery sweep between its host read and its write. The
// records follow OpenCode's own projection: an execution's start stamps `busy` with the event's millisecond, its end
// stamps `idle` strictly after the previous end, even within one millisecond, and every step leaves a message.
// Each property evaluation builds a fresh host, state directory, and plugin instance; a reload keeps the host and the
// state directory and builds a new instance over them, as OpenCode does.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import { Location } from "@opencode/schema/location";
import { ProjectID } from "@opencode/schema/project-id";
import { AbsolutePath } from "@opencode/schema/schema";
import {
  Cause,
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Scope,
  Stream,
} from "effect";
import type { Schema } from "effect";
import { TestClock } from "effect/testing";

import { platformLayer } from "../src/composition.ts";
import {
  applySessionEvent,
  registerDispatch,
  settleChildren,
} from "../src/feature/dispatch/dispatch.ts";
import { subscribeSessionEvents } from "../src/feature/dispatch/events.ts";
import { registerReport } from "../src/feature/report/report.ts";
import type { SessionId } from "../src/platform/host-id.ts";
import { Host, hostLocationKey } from "../src/platform/platform.ts";
import { EpochMillis } from "../src/platform/stored.ts";
import { Records } from "../src/records/records.ts";
import type { SealId } from "../src/seal/seal-id.ts";
import { ReviewReconciliation, SessionMarkers } from "../src/seal/seal.ts";
import { bindings } from "../src/workflow/review/binding.ts";
import {
  BindingIntent,
  bindingIntents,
} from "../src/workflow/review/binding/intent.ts";
import { reviewLayer } from "../src/workflow/review/bureau.ts";
import { ReviewLoadTime } from "../src/workflow/review/effect/arming.ts";
import {
  idleAfter,
  instructionEntries,
  sessionContext,
  sessionGet,
  sessionWait,
} from "./blackbox/doubles.ts";
import type { Hold } from "./blackbox/doubles.ts";
import { hostEventBus } from "./blackbox/event-bus.ts";
import { hostRegistry } from "./blackbox/registry.ts";

/** How the host records a settled turn. */
export type Outcome = "succeeded" | "failed" | "interrupted";

/** One entry of a session's history: a promoted input, a step an execution took, or the marker a settled turn leaves. */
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
      readonly kind: "step";
    }
  | {
      readonly at: number;
      readonly id: string;
      readonly kind: "turn";
      readonly outcome: Outcome;
    };

/**
 * What the host knows of a session: when it last became busy and idle, how its last turn ended, its history, and
 * whether it is executing. `revision` counts every change to the record; only the oracle reads it.
 */
export interface SessionRecord {
  agent: string;
  busy?: number;
  executing: boolean;
  history: HistoryEntry[];
  idle?: number;
  outcome?: Outcome;
  parent?: string;
  revision: number;
}

/** A child session as the host creates it: never run, nothing in its history. */
export const newSession = (agent: string, parent?: string): SessionRecord => ({
  agent,
  executing: false,
  history: [],
  revision: 0,
  ...(parent !== undefined && { parent }),
});

/** An execution starts now with `entry`, its first message: `busy` is stamped with this millisecond. */
export const start = (
  record: SessionRecord,
  at: number,
  entry: HistoryEntry
) => {
  record.busy = at;
  record.executing = true;
  record.history.push(entry);
  record.revision += 1;
};

/** The execution ends now as `outcome`: `idle` advances past the previous end, even within one millisecond. */
export const finish = (
  record: SessionRecord,
  at: number,
  outcome: Outcome,
  id: string
) => {
  record.idle = idleAfter(record.idle, at);
  record.outcome = outcome;
  record.executing = false;
  record.history.push({ at, id, kind: "turn", outcome });
  record.revision += 1;
};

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

/** The host's clock, which is the test clock, in milliseconds. */
export const now = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

const snapshot = (record: SessionRecord): SessionRecord => ({
  ...record,
  history: [...record.history],
});

const time = (at: number | undefined) =>
  at === undefined ? undefined : DateTime.makeUnsafe(at);

/** A new event bus, for a new plugin instance. */
const eventBus = hostEventBus<BusEvent>({
  acknowledgeHeld: false,
  droppable: false,
  hold: Effect.void,
});

/** The host's state: it outlives plugin reloads, and only the test changes it. */
export const makeHost = Effect.gen(function* makeHost() {
  const sessions = new Map<string, SessionRecord>();
  const entries = new Map<string, Map<string, string>>();

  /** The plugin's tool hooks: the host runs the last one registered under a name. */
  const registry = hostRegistry<never, never, HookHandler>({
    edits: "ignored",
  });

  /** The recovery sweep's reads, while a sweep is being recorded. */
  const reads: RecoveryRead[] = [];
  /** Each recovery `wait` on a session that is executing, which only the timeout ends. */
  const waits = yield* Queue.unbounded<string>();

  const state = {
    /** Hold the sweep's read of `session` (its record or its history) after `skip` others of it, until released. */
    barrier: Option.none<{
      readonly reading: Deferred.Deferred<true>;
      readonly release: Deferred.Deferred<true>;
      readonly session: string;
      skip: number;
    }>(),
    /** The barrier holds a read: reads made now are the overlapping live commands', not the sweep's. */
    holding: false,
    /** The step the trace is at, stamped on each recovery read. */
    moment: 0,
    recording: false,
  };

  let bus = yield* eventBus;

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

  /** Logs a sweep read of `session`; if the barrier waits for this one, holds it once the host has read. */
  const sweepRead = (kind: RecoveryRead["kind"], session: string) =>
    Effect.gen(function* sweepReading() {
      log(kind, session);
      const held = state.barrier;

      const barrier =
        Option.isSome(held) && state.recording && held.value.session === session
          ? held.value
          : undefined;

      if (barrier && barrier.skip > 0) {
        barrier.skip -= 1;
      } else if (barrier) {
        state.barrier = Option.none();
        state.holding = true;
        yield* Deferred.succeed(barrier.reading, true);
        yield* Deferred.await(barrier.release);
      }
    });

  /** The barrier holds a session's record and history reads, after the host read them; nothing else is held. */
  const hold: Hold = (operation) => {
    switch (operation.kind) {
      case "sessionGet": {
        return sweepRead("get", operation.sessionID);
      }

      case "sessionHistory": {
        return sweepRead("context", operation.sessionID);
      }

      default: {
        return Effect.void;
      }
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
      // The consumer asking for the next event means it finished the previous one.
      subscribe: (input?: { types?: readonly string[] }) =>
        bus.subscribe(input),
    },
    location: Location.Info.make({
      directory: AbsolutePath.make("/test"),
      project: {
        canonical: AbsolutePath.make("/test"),
        directory: AbsolutePath.make("/test"),
        id: ProjectID.global,
      },
    }),
    session: {
      context: sessionContext(
        hold,
        (sessionID) =>
          record(sessionID).history.map((entry) => {
            const created = { created: DateTime.makeUnsafe(entry.at) };

            if (entry.kind === "input") {
              return {
                id: entry.id,
                text: entry.text,
                time: created,
                type: "user",
              };
            }

            return entry.kind === "step"
              ? { id: entry.id, time: created, type: "assistant" }
              : {
                  id: entry.id,
                  outcome: entry.outcome,
                  time: created,
                  type: "idle",
                };
          }),
        { holdAt: "afterRead" }
      ),
      get: sessionGet(
        hold,
        (sessionID) => (sessions.has(sessionID) ? info(sessionID) : undefined),
        { holdAt: "afterRead" }
      ),
      instructions: { entry: instructionEntries(entries, hold) },
      interrupt: () => Effect.void,
      // Returns at once unless the session is executing; then only the caller's timeout ends it.
      wait: sessionWait((sessionID) => record(sessionID).executing, {
        waiting: (sessionID) => Queue.offer(waits, sessionID),
      }).wait,
    },
    tool: { hook: registry.hook("tool") },
  };

  // SAFETY: dispatch, the Review ports, and the recovery sweep touch only the host domains above.
  const host = Object.assign(Object.create(null) as Plugin.Context, ctx);

  return {
    /** Resolves once the plugin's consumer has handled the event, stamped with the host's (test) clock. */
    emit: (type: string, data: Payload) =>
      now.pipe(Effect.flatMap((created) => bus.emit({ created, data, type }))),
    entries,
    /** Runs a registered tool hook to completion. */
    hook: (name: string, event: Payload) =>
      Effect.suspend(() => {
        const handler = registry.hookHandlers(`tool.${name}`).at(-1);

        return handler ? handler(event) : Effect.die(`no ${name} hook`);
      }),
    host,
    reads,
    /** A new event bus for a new plugin instance: the old consumer is gone with its scope. */
    rebus: Effect.gen(function* rebus() {
      bus = yield* eventBus;
    }),
    record,
    sessions,
    state,
    waits,
  };
});

export type FakeHost = Effect.Success<typeof makeHost>;

/**
 * Dispatch's hooks, and an ordered consumer of the host's session events in the scope, as the Station's tap applies them
 * without the ship loop: each event is applied before the next is read, and a share that fails is logged as the tap logs
 * it (the suites settle runs themselves, so it marks nothing to reconcile).
 */
export const dispatchConsumer = Effect.gen(function* dispatchConsumer() {
  const host = yield* Host;

  yield* registerDispatch();
  yield* subscribeSessionEvents(host).pipe(
    Stream.runForEach((event) =>
      applySessionEvent(event).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning(
              `[directorate] the review's share of a ${event.type} event failed`,
              cause
            )
        )
      )
    ),
    Effect.forkScoped
  );
});

/** One plugin instance over `host` and the state directory: its services, and the scope a reload closes. */
export const loadPlugin = Effect.fnUntraced(function* loadPlugin(
  fake: FakeHost,
  stateDir: string
) {
  const scope = yield* Scope.make();
  const outer = yield* Effect.serviceOption(Scope.Scope);

  // Closed with the caller's scope, if it has one, so no test leaves an instance (its claims, its activation) running
  // into the next; `close` ends it earlier, as a reload does.
  if (Option.isSome(outer)) {
    yield* Scope.addFinalizer(outer.value, Scope.close(scope, Exit.void));
  }

  yield* fake.rebus;

  const services = yield* Layer.buildWithScope(
    reviewLayer.pipe(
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

  const { repairPendingIntents } = yield* Effect.gen(function* register() {
    const report = yield* registerReport();
    const binding = yield* bindings(report.autoReport, () => Effect.void);
    yield* dispatchConsumer;

    return binding;
  }).pipe(Effect.provide(services), Scope.provide(scope));

  return {
    /** Brings the review's actor up with no command, as the Station's boot adopts a home review. */
    adopt: (seal: SealId) =>
      ReviewReconciliation.use((review) => review.hydrateReview(seal)).pipe(
        Effect.provide(services)
      ),
    /**
     * Arms this instance as the plugin does at registration: from now on its reviews do unattended work on their own
     * (the property suites leave it unarmed, and sweep explicitly).
     */
    arm: now.pipe(
      Effect.flatMap((at) =>
        ReviewLoadTime.use((arming) => arming.arm(EpochMillis.make(at)))
      ),
      Effect.provide(services)
    ),
    /** Ends this instance, as a plugin reload does: its consumer stops and its memory goes. */
    close: Scope.close(scope, Exit.void),
    /** The saved seal, as storage holds it now. */
    load: (seal: SealId) =>
      Effect.flatMap(Effect.service(Records), (store) => store.load(seal)).pipe(
        Effect.provide(services)
      ),
    /** Runs `effect` with this instance's services. */
    provide: Effect.provide(services),
    /** The fixture pre-commits its seal; Binding repairs the remaining session marker. */
    record: (session: SessionId, seal: SealId) =>
      Effect.gen(function* recordSeal() {
        const pending = yield* bindingIntents;
        yield* pending.save(
          BindingIntent.make({
            kind: "repair",
            link: "none",
            location: hostLocationKey(fake.host.location),
            proposed: seal,
            session,
            version: 1,
          })
        );
        yield* repairPendingIntents;
        assert.equal(
          yield* SessionMarkers.use((markers) =>
            markers.recordedMarker(session)
          ),
          seal
        );
      }).pipe(Effect.provide(services)),
    /** A recovery sweep over the seal as storage holds it now (what a review's own watch runs), forked. */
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
