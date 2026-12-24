// A controlled OpenCode host for Dispatch's property suite, assembled from the shared fake host's pieces (`blackbox/`):
// tool hooks, one ordered event bus served an event per pull, session and instruction doubles over the host's own
// session records and histories. The
// records follow OpenCode's own projection: an execution's start stamps `busy` with the event's millisecond, its end
// stamps `idle` strictly after the previous end, even within one millisecond, and every step leaves a message.
// Each property evaluation builds a fresh host, state directory, and plugin instance; a reload keeps the host and the
// state directory and builds a new instance over them, as OpenCode does.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import { Location } from "@opencode/schema/location";
import { ProjectID } from "@opencode/schema/project-id";
import { AbsolutePath } from "@opencode/schema/schema";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  Cause,
  Clock,
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  Exit,
  Layer,
  Option,
  Scope,
  Stream,
} from "effect";
import type { Schema } from "effect";

import { platformLayer } from "../src/composition.ts";
import {
  applySessionEvent,
  registerDispatch,
} from "../src/dispatch/dispatch.ts";
import { subscribeSessionEvents } from "../src/dispatch/events.ts";
import type { SessionId } from "../src/platform/host-id.ts";
import { Host, SessionHints } from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import { SessionMarkers } from "../src/review/session-ports.ts";
import type { SealId } from "../src/seal/seal-id.ts";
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
import { coldReviewLayer } from "./cold-prep.ts";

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
 * whether it is executing.
 */
export interface SessionRecord {
  agent: string;
  busy?: number;
  executing: boolean;
  history: HistoryEntry[];
  idle?: number;
  outcome?: Outcome;
  parent?: string;
}

/** A child session as the host creates it: never run, nothing in its history. */
export const newSession = (agent: string, parent?: string): SessionRecord => {
  const parentFields = parent === undefined ? {} : { parent };

  return {
    agent,
    executing: false,
    history: [],
    ...parentFields,
  };
};

/** An execution starts now with `entry`, its first message: `busy` is stamped with this millisecond. */
export const start = (
  record: SessionRecord,
  at: number,
  entry: HistoryEntry
) => {
  record.busy = at;
  record.executing = true;
  record.history.push(entry);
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
};

interface BusEvent {
  readonly created: number;
  readonly data: Payload;
  readonly type: string;
}

/** A hook event or event payload, as the host hands it over. */
type Payload = Readonly<Record<string, Schema.Json>>;

type HookHandler = (event: Payload) => Effect.Effect<void>;

/** The host's clock, which is the test clock, in milliseconds. */
export const now = Clock.currentTimeMillis;

const time = (at: number | undefined) =>
  at === undefined ? undefined : DateTime.makeUnsafe(at);

/** A new event bus, for a new plugin instance. */
const eventBus = hostEventBus<BusEvent>({
  acknowledgeHeld: false,
  droppable: false,
  hold: Effect.succeed("released" as const),
});

const hold: Hold = () => Effect.void;

/** The host's state: it outlives plugin reloads, and only the test changes it. */
export const makeHost = Effect.gen(function* makeHost() {
  const sessions = new Map<string, SessionRecord>();
  const entries = new Map<string, Map<string, string>>();

  /** The plugin's tool hooks: the host runs the last one registered under a name. */
  const registry = hostRegistry<never, never, HookHandler>({
    edits: "ignored",
  });

  let bus = yield* eventBus;

  const record = (session: string) => {
    const found = sessions.get(session);

    if (!found) {
      throw new Error(`the host has no session ${session}`);
    }

    return found;
  };

  const info = (sessionID: string) => {
    const r = record(sessionID);

    const outcomeFields = r.outcome ? { outcome: r.outcome } : {};

    return {
      agent: r.agent,
      id: sessionID,
      location: { directory: "/test" },
      ...outcomeFields,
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
      wait: sessionWait((sessionID) => record(sessionID).executing).wait,
    },
    tool: { hook: registry.hook("tool") },
  };

  // SAFETY: Dispatch and the Review ports touch only the host domains above.
  const host = fromPartial<Plugin.Context>(ctx);

  return {
    /** Resolves once the plugin's consumer has handled the event, stamped with the host's (test) clock. */
    emit: (type: string, data: Payload) =>
      now.pipe(Effect.flatMap((created) => bus.emit({ created, data, type }))),
    entries,
    /** Runs a registered tool hook to completion. */
    hook: (name: string, event: Payload) =>
      Effect.suspend(() => {
        const handlers = registry.hookHandlers(`tool.${name}`);

        return handlers.length > 0
          ? Effect.forEach(handlers, (handler) => handler(event), {
              concurrency: 1,
              discard: true,
            })
          : Effect.sync(() => {
              throw new Error(`no ${name} hook`);
            });
      }),
    host,
    /** A new event bus for a new plugin instance: the old consumer is gone with its scope. */
    rebus: Effect.gen(function* rebus() {
      registry.hooks.clear();
      bus = yield* eventBus;
    }),
    record,
    sessions,
  };
}).pipe(Effect.withSpan("Directorate.makeHost"));

export type FakeHost = Effect.Success<typeof makeHost>;

/**
 * Dispatch's hooks, and an ordered consumer of the host's session events in the scope, as the Station's tap applies them
 * each event is applied before the next is read, and a failure is logged as the tap logs it.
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
}).pipe(Effect.withSpan("Directorate.dispatchConsumer"));

// Reuse the layer graph, but build its stateful services in each new plugin scope.
const dispatchReviewLayer = coldReviewLayer.pipe(
  Layer.provideMerge(platformLayer)
);

/** One plugin instance over `host` and the state directory: its services, and the scope a reload closes. */
export const loadPlugin = Effect.fnUntraced(function* loadPlugin(
  fake: FakeHost,
  stateDir: string,
  consumer: typeof dispatchConsumer = dispatchConsumer
) {
  const scope = yield* Scope.make();
  const outer = yield* Effect.serviceOption(Scope.Scope);

  // Closed with the caller's scope, if it has one, so no test leaves an instance (its claims, its activation) running
  // into the next; `close` ends it earlier, as a reload does.
  if (Option.isSome(outer)) {
    yield* Scope.addFinalizer(outer.value, Scope.close(scope, Exit.void));
  }

  yield* fake.rebus;

  const services = yield* Layer.buildWithScope(dispatchReviewLayer, scope).pipe(
    Effect.provideService(Host, fake.host),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
    ),
    Effect.map(Context.add(Host, fake.host))
  );

  const records = Context.get(services, Records);
  yield* consumer.pipe(Effect.provide(services), Scope.provide(scope));

  return {
    /** Ends this instance, as a plugin reload does: its consumer stops and its memory goes. */
    close: Scope.close(scope, Exit.void),
    /** The saved seal, as storage holds it now. */
    load: (seal: SealId) => records.load(seal).pipe(Effect.provide(services)),
    /** Runs `effect` with this instance's services. */
    provide: Effect.provide(services),
    /** Seeds the session marker and hint for the pre-committed seal without running a Binding actor. */
    record: (session: SessionId, seal: SealId) =>
      Effect.gen(function* recordSeal() {
        const stored = yield* records.load(seal);
        const markers = yield* SessionMarkers;
        const hints = yield* SessionHints;

        yield* markers.putMarker(session, stored);
        yield* hints.hintSeal(session, seal);
        assert.equal(yield* markers.recordedMarker(session), seal);
      }).pipe(Effect.provide(services)),
  };
});

export type PluginInstance = Effect.Success<ReturnType<typeof loadPlugin>>;
