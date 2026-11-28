// A controlled OpenCode host for Ship's property checks. It loads the whole plugin through its public entry, serves its
// events one at a time, and records Ship's effects from the host's side: each input Ship asked it to admit, with what
// storage held at that moment, and each warning. Faults are armed on the host, never in the plugin. Session records
// follow OpenCode's own projection: an execution's start stamps `busy` with its millisecond, and its end stamps `idle`
// strictly after the previous end, even within one millisecond.
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Agent } from "@opencode/plugin/effect";
import type { Skill } from "@opencode/plugin/effect";
import type {
  SessionContext,
  SessionIdle,
} from "@opencode/plugin/effect/session";
import { Session } from "@opencode/schema/session";
import type { SessionInbox } from "@opencode/schema/session-inbox";
import { SessionMessage } from "@opencode/schema/session-message";
import {
  Clock,
  ConfigProvider,
  Data,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  LogLevel,
  Option,
  Predicate,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect";
import type { Types } from "effect";
import { TestClock } from "effect/testing";

import directorate from "../src/index.ts";

type HostContext = Parameters<typeof directorate.effect>[0];

type CommandEditor = Parameters<
  Parameters<HostContext["command"]["transform"]>[0]
>[0];

type CommandDefinition = Parameters<CommandEditor["add"]>[0];

type SubmittedPrompt = Parameters<HostContext["session"]["prompt"]>[0];

type SyntheticPrompt = Parameters<HostContext["session"]["synthetic"]>[0];

export type InboxItem = SessionInbox.User | SessionInbox.Synthetic;

type ToolInput = Readonly<Record<string, Schema.Json>>;

interface ToolContext {
  agent: string;
  id: string;
  messageID: string;
  sessionID: string;
}

interface RegisteredTool {
  execute: (
    input: ToolInput,
    context: ToolContext
  ) => Effect.Effect<{ content: string }, Error>;
  input: Schema.Codec<ToolInput, ToolInput>;
  name: string;
}

export type ModelMessages = SessionContext["messages"];

interface ContextEvent {
  agent: string;
  messages: ModelMessages;
  sessionID: string;
  system: { text: string }[];
  tools: Record<string, Record<string, never>>;
}

export interface BusEvent {
  created?: number;
  data: object;
  type: string;
}

/** The host refusing an input before queueing it: a typed failure, as OpenCode reports one. */
class Refused extends Data.TaggedError("Refused")<{ message: string }> {}

/** One input Ship asked the host to admit, and what the host knew when it asked. */
export interface Attempt {
  /** The host queued it. An input lost or refused before queueing is attempted, not accepted. */
  accepted: boolean;
  /** Sent as a synthetic marker (Ship's own continuation), not as the user's command prompt. */
  automatic: boolean;
  /** The session was executing a turn when Ship asked. */
  executing: boolean;
  id: string;
  /** Inputs from earlier attempts that were still queued in the host when Ship asked. */
  pendingEarlier: string[];
  /** The host's sequence number when Ship asked. */
  seq: number;
  /** The ship record's `inbox.id` in storage at that moment, if any. */
  storedInbox: string | undefined;
}

/**
 * A host fault, armed for the next moment it matches: `intent` fails the write that first names an input no attempt has
 * used; `refuse` refuses the next admission (typed); `lost` dies before queueing it, `uncertain` after; `ack` fails the
 * first ship write after an accepted admission; `crash` makes every ship write fail after one (the process is gone);
 * `hold` blocks the next admission until released.
 */
export type Fault =
  | "intent"
  | "refuse"
  | "lost"
  | "uncertain"
  | "ack"
  | "crash"
  | "hold";

/** The session's record beyond its history, and whether the host is executing it. */
interface SessionRecord {
  agent: string;
  busy?: number;
  executing?: boolean;
  idle?: number;
  outcome?: "succeeded" | "failed" | "interrupted";
  parentID?: string;
}

/** What OpenCode keeps across plugin reloads, and what the checks observe of it. */
export interface Host {
  ackPending: boolean;
  armed: Fault | undefined;
  attempts: Attempt[];
  crashed: boolean;
  /** A fault fired since the last `take`. */
  fired: boolean;
  gate:
    | { entered: Deferred.Deferred<true>; release: Deferred.Deferred<true> }
    | undefined;
  history: Map<string, (InboxItem | SessionMessage.Idle)[]>;
  queued: InboxItem[];
  repo: string;
  seq: number;
  sessions: Map<string, SessionRecord>;
  storage: Map<string, Schema.Json>;
  warnings: string[];
}

export const SHIP_KEY = "ship:";

const SETUP_TIME = DateTime.toEpochMillis(
  DateTime.makeUnsafe("2026-06-01T00:00:00.000Z")
);

/** Runs start an hour after the setup's seal. */
const RUN_TIME = SETUP_TIME + Duration.toMillis(Duration.hours(1));

const LIAISON = "directorate_liaison";

const InboxIdSchema = Schema.Struct({
  inbox: Schema.optional(Schema.Struct({ id: Schema.String })),
});

/** The input a stored ship record names, read as the host stores it. */
export const storedInboxOf = (value: Schema.Json | undefined) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(InboxIdSchema)(value))?.inbox
    ?.id;

/** An execution of `sessionID` starts at `at`: `busy` takes that millisecond. */
export const started = (host: Host, sessionID: string, at: number) => {
  host.sessions.set(sessionID, {
    agent: "build",
    ...host.sessions.get(sessionID),
    busy: at,
    executing: true,
  });
};

/** The execution ends at `at` as `outcome`: `idle` lands past the previous end, even within one millisecond. */
export const ended = (
  host: Host,
  sessionID: string,
  at: number,
  outcome: "succeeded" | "failed" | "interrupted"
) => {
  const record = host.sessions.get(sessionID);
  const last = record?.idle;

  host.sessions.set(sessionID, {
    agent: "build",
    ...record,
    executing: false,
    idle: last === undefined ? at : Math.max(at, last + 1),
    outcome,
  });
};

/** The next host sequence number. */
export const tick = (host: Host) => {
  host.seq += 1;

  return host.seq;
};

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });

/** The working tree's edit `n`, each with its own fingerprint. Edit 0 is the reviewed tree. */
const editSource = (n: number) =>
  `export const a = 2\nexport const div = (x: number, y: number) => x / y\n${n ? `// edit ${n}\n` : ""}`;

const makeHost = (repo: string): Host => ({
  ackPending: false,
  armed: undefined,
  attempts: [],
  crashed: false,
  fired: false,
  gate: undefined,
  history: new Map(),
  queued: [],
  repo,
  seq: 0,
  sessions: new Map(),
  storage: new Map(),
  warnings: [],
});

/** Serves one event per pull, so the plugin asking for the next event means it finished the previous one. */
const eventBus = Effect.fnUntraced(function* eventBus() {
  const queue = yield* Queue.unbounded<{
    event: BusEvent & { created: number };
    handled: Deferred.Deferred<true>;
  }>();

  let current: Deferred.Deferred<true> | undefined;

  const stamp = (event: BusEvent) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => ({ created: now, ...event }))
    );

  const offer = Effect.fnUntraced(function* offer(event: BusEvent) {
    const handled = yield* Deferred.make<true>();
    yield* Queue.offer(queue, { event: yield* stamp(event), handled });

    return handled;
  });

  /** Done once the instance closes: its consumer will pull nothing more. */
  const closed = yield* Deferred.make<true>();

  return {
    /** Resolves once the plugin has handled the event, or its instance has closed. */
    emit: (event: BusEvent) =>
      offer(event).pipe(
        Effect.flatMap((handled) =>
          Effect.raceFirst(Deferred.await(handled), Deferred.await(closed))
        ),
        Effect.asVoid
      ),
    /** Queues the event without waiting for it. */
    post: (event: BusEvent) => offer(event).pipe(Effect.asVoid),
    /** Releases every caller still waiting on this instance. */
    shut: Deferred.succeed(closed, true),
    subscribe: ({ types }: { types?: readonly string[] } = {}) =>
      Stream.fromEffectRepeat(
        Effect.gen(function* subscribe() {
          if (current) {
            yield* Deferred.succeed(current, true);
          }

          const next = yield* Queue.take(queue);
          current = next.handled;

          return next.event;
        })
      ).pipe(Stream.filter((event) => !types || types.includes(event.type))),
  };
});

const disarm = (host: Host) => {
  host.armed = undefined;
  host.fired = true;
};

/** The host's storage write, with the storage faults it has armed. */
const store = (host: Host, key: string, value: Schema.Json) =>
  Effect.suspend(() => {
    const ship = key.startsWith(SHIP_KEY);
    const inbox = storedInboxOf(value);

    if (ship && host.crashed) {
      host.fired = true;

      return Effect.die(new Error("the server process is gone"));
    }

    if (
      ship &&
      host.armed === "intent" &&
      inbox !== undefined &&
      !host.attempts.some(({ id }) => id === inbox)
    ) {
      disarm(host);

      return Effect.die(new Error("the intent write failed"));
    }

    if (ship && host.ackPending) {
      host.ackPending = false;
      host.fired = true;

      return Effect.die(new Error("the acknowledgment write failed"));
    }

    host.storage.set(key, structuredClone(value));

    return Effect.void;
  });

/**
 * One plugin instance on `host`. It runs on the caller's clock and logger, so its background fibers do too; `napped`
 * runs each time its sweep goes back to sleep.
 */
const instance = Effect.fnUntraced(function* instance(
  host: Host,
  state: string,
  napped: Effect.Effect<void>,
  waits: Queue.Queue<string>,
  drive: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>
) {
  const bus = yield* eventBus();
  const tools = new Map<string, RegisteredTool>();
  const agents = new Map<string, Types.DeepMutable<Agent.Info>>();
  /** Each default agent the plugin chose, in order. */
  const defaults: (string | undefined)[] = [];
  const skills = new Map<string, Skill.Info>();
  const commands = new Map<string, CommandDefinition>();
  const contextHooks: ((event: ContextEvent) => Effect.Effect<void>)[] = [];
  const scope = yield* Scope.make();
  const clock = yield* Clock.Clock;

  const createdNow = () => ({
    created: DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()),
  });

  const enqueue = Effect.fnUntraced(function* enqueue(item: InboxItem) {
    const existing = host.queued.find(({ id }) => id === item.id);

    if (existing) {
      return existing;
    }

    host.queued.push(item);
    yield* bus.post({
      data: { inboxID: item.id, item, sessionID: item.sessionID },
      type: "session.inbox.enqueued",
    });

    return item;
  });

  /** One admission of a Ship input, with whatever fault the host has armed for it. */
  const admit = Effect.fnUntraced(function* admit(
    automatic: boolean,
    item: InboxItem
  ) {
    const attempt: Attempt = {
      accepted: false,
      automatic,
      executing: host.sessions.get(item.sessionID)?.executing === true,
      id: item.id,
      pendingEarlier: host.queued.flatMap(({ id }) =>
        host.attempts.some((earlier) => earlier.id === id) ? [id] : []
      ),
      seq: tick(host),
      storedInbox: storedInboxOf(
        host.storage.get(`${SHIP_KEY}${item.sessionID}`)
      ),
    };

    host.attempts.push(attempt);

    const { gate } = host;

    if (host.armed === "hold" && gate) {
      disarm(host);
      yield* Deferred.succeed(gate.entered, true);
      yield* Deferred.await(gate.release);
    }

    if (host.armed === "refuse") {
      disarm(host);

      return yield* new Refused({ message: "The host refused the input." });
    }

    if (host.armed === "lost") {
      disarm(host);

      return yield* Effect.die(new Error("admission lost before queueing"));
    }

    const queued = yield* enqueue(item);
    attempt.accepted = true;

    if (host.armed === "uncertain") {
      disarm(host);

      return yield* Effect.die(new Error("admission failed after queueing"));
    }

    if (host.armed === "crash") {
      disarm(host);
      host.crashed = true;
    }

    if (host.armed === "ack") {
      disarm(host);
      host.ackPending = true;
    }

    return queued;
  });

  const ctx = {
    agent: {
      transform: (register: Parameters<HostContext["agent"]["transform"]>[0]) =>
        Effect.sync(() =>
          register({
            default: (id) => {
              defaults.push(id);
            },
            get: (id) => agents.get(id),
            list: () => [...agents.values()],
            remove: (id) => {
              agents.delete(id);
            },
            update: (id, update) => {
              const agent =
                agents.get(id) ?? Agent.Info.default(Agent.ID.make(id));

              update(agent);
              agents.set(id, agent);
            },
          })
        ),
    },
    app: { version: "2.4.2" },
    command: {
      transform: (register: (editor: CommandEditor) => void) =>
        Effect.sync(() => {
          register({
            add: (definition) => {
              commands.set(definition.name, definition);
            },
          });
        }),
    },
    event: { subscribe: bus.subscribe },
    location: { directory: host.repo },
    model: { list: () => Effect.succeed({ data: [] }) },
    permission: { assert: () => Effect.void, hook: () => Effect.void },
    rpc: {
      register: () => Effect.succeed({ events: { emit: () => Effect.void } }),
    },
    session: {
      context: ({ sessionID }: { sessionID: string }) =>
        Effect.sync(() =>
          (host.history.get(sessionID) ?? []).map((entry) =>
            entry.type === "idle"
              ? entry
              : {
                  ...entry.payload,
                  id: entry.id,
                  time: entry.time,
                  type: entry.type,
                }
          )
        ),
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.sync(() => {
          const record = host.sessions.get(sessionID);
          const { busy, idle } = record ?? {};

          return {
            agent: record?.agent,
            id: sessionID,
            location: { directory: host.repo },
            outcome: record?.outcome,
            parentID: record?.parentID,
            time: {
              busy: busy === undefined ? undefined : DateTime.makeUnsafe(busy),
              idle: idle === undefined ? undefined : DateTime.makeUnsafe(idle),
            },
          };
        }),
      hook: (
        name: "compaction" | "context" | "generate" | "experimental.idle",
        handler: (event: ContextEvent | SessionIdle) => Effect.Effect<void>
      ) =>
        Effect.sync(() => {
          if (name === "context") {
            contextHooks.push(handler);
          }
        }),
      instructions: {
        entry: {
          list: () => Effect.succeed([]),
          put: () => Effect.void,
          remove: () => Effect.void,
        },
      },
      interrupt: () => Effect.void,
      prompt: (input: SubmittedPrompt) =>
        admit(false, {
          delivery: input.delivery ?? "queue",
          id: SessionMessage.ID.make(String(input.id)),
          payload: { metadata: input.metadata, text: input.text },
          sessionID: Session.ID.make(input.sessionID),
          time: createdNow(),
          type: "user",
        }),
      synthetic: (input: SyntheticPrompt) =>
        admit(true, {
          delivery: input.delivery ?? "steer",
          id: SessionMessage.ID.make(String(input.id)),
          payload: {
            description: input.description,
            metadata: input.metadata,
            text: input.text,
          },
          sessionID: Session.ID.make(input.sessionID),
          time: createdNow(),
          type: "synthetic",
        }),
      // Returns at once unless the session is executing; then only the caller's timeout ends it.
      wait: ({ sessionID }: { sessionID: string }) =>
        Effect.suspend(() =>
          host.sessions.get(sessionID)?.executing
            ? Queue.offer(waits, sessionID).pipe(Effect.andThen(Effect.never))
            : Effect.void
        ),
    },
    skill: {
      transform: (register: Parameters<HostContext["skill"]["transform"]>[0]) =>
        Effect.sync(() =>
          register({
            add: (skill) => {
              skills.set(skill.id, skill);
            },
            get: (id) => skills.get(id),
            list: () => [...skills.values()],
            remove: (id) => {
              skills.delete(id);
            },
            update: (id, update) => {
              const skill = skills.get(id);

              if (skill) {
                update(skill);
              }
            },
          })
        ),
    },
    storage: {
      get: (key: string) =>
        Effect.sync(() => structuredClone(host.storage.get(key))),
      remove: (key: string) =>
        Effect.sync(() => {
          host.storage.delete(key);
        }),
      scan: ({ prefix }: { prefix: string }) =>
        Effect.sync(() => ({
          entries: [...host.storage].flatMap(([key, value]) =>
            key.startsWith(prefix) ? [{ key, value }] : []
          ),
        })),
      set: (key: string, value: Schema.Json) => store(host, key, value),
    },
    tool: {
      hook: () => Effect.void,
      transform: (
        register: (editor: { add: (tool: RegisteredTool) => void }) => void
      ) =>
        Effect.sync(() =>
          register({
            add: (tool) => {
              tools.set(tool.name, tool);
            },
          })
        ),
    },
  };

  // SAFETY: the controlled host provides every HostContext domain the plugin touches.
  const hostContext = Object.assign(Object.create(null) as HostContext, ctx);

  const config = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      DIRECTORATE_SETTINGS: path.join(state, "settings.json"),
      DIRECTORATE_STATE_DIR: state,
    })
  );

  // Each sweep ends by sleeping until the next one, so that sleep tells when a sweep has finished.
  const watched: Clock.Clock = {
    currentTimeMillis: clock.currentTimeMillis,
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
    currentTimeNanos: clock.currentTimeNanos,
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    sleep: (duration) =>
      (Duration.toMillis(duration) === 30_000 ? napped : Effect.void).pipe(
        Effect.andThen(clock.sleep(duration))
      ),
  };

  yield* directorate
    .effect(hostContext)
    .pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provide(config),
      Effect.provideService(Clock.Clock, watched)
    );

  const command = (sessionID: string, text: string) =>
    Effect.suspend(() => {
      const ship = commands.get("directorate-ship");

      return ship
        ? ship.execute({
            delivery: "queue",
            prompt: { text },
            sessionID: Session.ID.make(sessionID),
          })
        : Effect.die(new Error("no /directorate-ship command"));
    });

  const call = (
    name: string,
    input: ToolInput,
    agent: string,
    sessionID: string
  ) =>
    Effect.suspend(() => {
      const tool = tools.get(name);

      return tool
        ? Schema.decodeEffect(tool.input)(input).pipe(
            Effect.flatMap((decoded) =>
              tool.execute(decoded, {
                agent,
                id: "c",
                messageID: "m",
                sessionID,
              })
            )
          )
        : Effect.die(new Error(`no ${name} tool`));
    });

  /** A model request for the session, as OpenCode assembles it: the hooks may rewrite `messages` in place. */
  const context = (sessionID: string, messages: ModelMessages) =>
    Effect.forEach(
      contextHooks,
      (hook) =>
        hook({ agent: "build", messages, sessionID, system: [], tools: {} }),
      { discard: true }
    );

  return {
    bus: {
      ...bus,
      emit: (event: BusEvent) => drive(bus.emit(event)),
    },
    call,
    close: Scope.close(scope, Exit.void).pipe(Effect.andThen(bus.shut)),
    command: (sessionID: string, text: string) =>
      drive(command(sessionID, text)),
    context: (sessionID: string, messages: ModelMessages) =>
      drive(context(sessionID, messages)),
  };
});

export type Instance = Effect.Success<ReturnType<typeof instance>>;

/**
 * The plugin on `host`, reloadable. `load` closes the instance before it and returns once the new one's sweep sleeps;
 * `sweep` moves the clock to the next sweep and returns once it has finished.
 */
export const plugins = Effect.fnUntraced(function* plugins(
  host: Host,
  state: string
) {
  let current: Instance | undefined;
  let nap = yield* Deferred.make<true>();
  /** Each `wait` on a session that is executing, which only the caller's timeout ends. */
  const waits = yield* Queue.unbounded<string>();

  const napped = Effect.suspend(() => Deferred.succeed(nap, true));

  /** Runs `effect`, moving the clock past the wait's timeout whenever the plugin waits on an executing session. */
  const drive = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* driving() {
      const fiber = yield* Effect.forkChild(effect);

      for (;;) {
        const done = yield* Effect.raceFirst(
          Effect.asSome(Fiber.await(fiber)),
          Queue.take(waits).pipe(Effect.as(Option.none<Exit.Exit<A, E>>()))
        );

        if (Option.isSome(done)) {
          return yield* done.value;
        }

        yield* TestClock.adjust("250 millis");
      }
    });

  const untilNap = Effect.fnUntraced(function* untilNap(
    start: Effect.Effect<void>
  ) {
    const next = yield* Deferred.make<true>();
    nap = next;
    yield* drive(start.pipe(Effect.andThen(Deferred.await(next))));
  });

  /** The current instance. */
  const live = Effect.suspend(() =>
    current ? Effect.succeed(current) : Effect.die(new Error("no plugin"))
  );

  return {
    /** Closes the current instance, if any. */
    close: Effect.suspend(() => {
      const closing = current;
      current = undefined;

      return closing ? closing.close : Effect.void;
    }),
    /** Takes the current instance out of service, to close it while it still works. */
    detach: Effect.sync(() => {
      const closing = current;
      current = undefined;

      return closing;
    }),
    live,
    load: untilNap(
      Effect.gen(function* load() {
        const closing = current;
        current = undefined;

        if (closing) {
          yield* closing.close;
        }

        host.crashed = false;
        host.ackPending = false;
        current = yield* instance(host, state, napped, waits, drive);
      })
    ),
    sweep: untilNap(TestClock.adjust("30 seconds")),
    /** Releases a caller waiting for a sweep that a reload cut short. */
    wake: napped,
  };
});

export type Plugins = Effect.Success<ReturnType<typeof plugins>>;

/** Logs each warning into `warnings`, for the run's checks to account for. */
const warningsInto = (warnings: string[]) =>
  Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (LogLevel.isGreaterThanOrEqualTo(logLevel, "Warn")) {
        warnings.push(
          (Array.isArray(message) ? message : [message])
            .map((part) => (Predicate.isString(part) ? part : String(part)))
            .join(" ")
        );
      }
    }),
  ]);

/** Runs `effect` on a fresh virtual clock set to `at`, logging each warning into `warnings`. */
export const virtual = <A, E>(
  warnings: string[],
  effect: Effect.Effect<A, E>,
  at = RUN_TIME
) =>
  TestClock.setTime(at).pipe(
    Effect.andThen(effect),
    Effect.provide(Layer.merge(TestClock.layer(), warningsInto(warnings)))
  );

/** What every run starts from: a paused ship whose one reported review has a confirmed finding on the reviewed tree. */
export interface Fixture {
  lead: string;
  repo: string;
  root: string;
  seal: string;
  seed: Schema.Json;
  state: string;
}

const sealOf = (out: string) =>
  /(?:Containment sealed|Resumed containment) `(?<seal>directorate-[^`]+)`/u.exec(
    out
  )?.groups?.seal;

const ShipIdOf = Schema.Struct({ id: Schema.String });

/** A repository with uncommitted changes, and an empty state directory for its reviews. */
const directories = () => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "directorate-ship-property-"))
  );

  const repo = path.join(root, "repo");
  const state = path.join(root, "state");

  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(state);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "user.email", "t@e.com");
  git(repo, "config", "user.name", "t");
  writeFileSync(path.join(repo, "src/a.ts"), "export const a = 1\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  writeFileSync(path.join(repo, "src/a.ts"), editSource(0));

  return { repo, root, state };
};

/** The setup's review: its Liaison seals for the ship, an Auditor files a finding, Compliance confirms it, and it reports. */
const review = Effect.fnUntraced(function* review(
  plugin: Instance,
  shipID: string,
  reviewer: string
) {
  const sealed = yield* plugin.call(
    "directorate_seal",
    { scope: "local", ship: shipID },
    LIAISON,
    reviewer
  );

  const seal = sealOf(sealed.content);

  if (!seal) {
    return yield* Effect.die(new Error(sealed.content));
  }

  yield* plugin.call("directorate_diff", { seal }, LIAISON, reviewer);
  yield* plugin.call(
    "directorate_ledger_add",
    {
      consequence: "Infinity",
      evidence: ["src/a.ts:2"],
      kind: "defect",
      lens: "correctness",
      line: 2,
      path: "src/a.ts",
      quote: "export const div = (x: number, y: number) => x / y",
      seal,
      severity: "important",
      title: "Division by zero",
      trigger: "y=0",
    },
    "directorate_auditor",
    "ses_property-scout"
  );
  yield* plugin.call(
    "directorate_ledger_verdict",
    {
      evidence: ["src/a.ts:2"],
      id: "F1",
      rationale: "division is unguarded",
      seal,
      verdict: "confirmed",
    },
    "directorate_compliance",
    "ses_property-compliance"
  );
  yield* plugin.call("directorate_report", { seal }, LIAISON, reviewer);

  return seal;
});

/**
 * Builds the fixture once, through the plugin itself: a ship starts, its Liaison seals and reports a review with one
 * confirmed finding, and the user pauses the ship. The host's ship record at that point seeds every run.
 */
export const prepare = Effect.fnUntraced(function* prepare() {
  const { repo, root, state } = directories();
  const host = makeHost(repo);
  const lead = "ses_property-lead";
  const reviewer = "ses_property-reviewer";
  const warnings: string[] = [];

  host.sessions.set(lead, { agent: "build" });
  host.sessions.set(reviewer, { agent: LIAISON, parentID: lead });

  const built = yield* virtual(
    warnings,
    Effect.gen(function* setup() {
      const loader = yield* plugins(host, state);
      yield* loader.load;
      const plugin = yield* loader.live;

      for (const [sessionID, record] of host.sessions) {
        yield* plugin.bus.emit({
          data: { agent: record.agent, parentID: record.parentID, sessionID },
          type: "session.created",
        });
      }

      yield* plugin.command(lead, "--scope local");
      const kickoff = host.queued.shift();

      if (!kickoff) {
        return yield* Effect.die(new Error("the ship sent no kickoff"));
      }

      host.history.set(lead, [kickoff]);
      yield* plugin.bus.emit({
        data: { inboxID: kickoff.id, sessionID: lead },
        type: "session.inbox.delivered",
      });

      const { id } = yield* Schema.decodeUnknownEffect(ShipIdOf)(
        host.storage.get(`${SHIP_KEY}${lead}`)
      );

      const seal = yield* review(plugin, id, reviewer);
      yield* plugin.command(lead, "pause");
      yield* loader.close;

      const seed = host.storage.get(`${SHIP_KEY}${lead}`);

      return seed === undefined
        ? yield* Effect.die(new Error("the ship left no record"))
        : { seal, seed };
    }),
    SETUP_TIME
  );

  return warnings.length
    ? yield* Effect.die(new Error(warnings.join("\n")))
    : ({ ...built, lead, repo, root, state } satisfies Fixture);
});

/** Removes the fixture's directories. */
export const dispose = (fixture: Fixture) =>
  rmSync(fixture.root, { force: true, recursive: true });

/** A fresh host for one run: the seed in storage, the lead session, and the reviewed tree. */
export const reset = (fixture: Fixture) => {
  const host = makeHost(fixture.repo);
  writeFileSync(path.join(fixture.repo, "src/a.ts"), editSource(0));
  host.storage.set(`${SHIP_KEY}${fixture.lead}`, structuredClone(fixture.seed));
  host.sessions.set(fixture.lead, { agent: "build" });

  return host;
};

/** Writes edit `n` into the fixture's tree. */
export const edit = (fixture: Fixture, n: number) =>
  writeFileSync(path.join(fixture.repo, "src/a.ts"), editSource(n));
