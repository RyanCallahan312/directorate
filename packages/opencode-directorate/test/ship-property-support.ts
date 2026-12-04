// A controlled OpenCode host for Ship's property checks, assembled from the shared fake host's pieces (`blackbox/`): its
// event bus, inbox, doubles, registry, invokers and faults. It loads the whole plugin through its public entry, serves
// its events one at a time, and records Ship's effects from the host's side: each input Ship asked it to admit, with
// what storage held at that moment, and each warning. Faults are armed on the host, never in the plugin. Session records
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
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as turn } from "node:timers/promises";

import type { SessionContext } from "@opencode/plugin/effect/session";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import {
  Clock,
  ConfigProvider,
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
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import directorate from "../src/index.ts";
import {
  idleAfter,
  instructionEntries,
  sessionContext,
  sessionGet,
  sessionWait,
  storageDouble,
} from "./blackbox/doubles.ts";
import type { Hold, Instructions } from "./blackbox/doubles.ts";
import { hostEventBus } from "./blackbox/event-bus.ts";
import type {
  BusEvent,
  RegisteredTool,
  SessionHookEvent,
  SubmittedPrompt,
  SyntheticPrompt,
  ToolInput,
} from "./blackbox/fake-host.ts";
import { hostFaults } from "./blackbox/faults.ts";
import type { HostFault, HostFaults } from "./blackbox/faults.ts";
import { hostInbox } from "./blackbox/inbox.ts";
import type { HostInbox, InboxItem } from "./blackbox/inbox.ts";
import { decodedCall, runCommand } from "./blackbox/invokers.ts";
import { hostRegistry } from "./blackbox/registry.ts";
import { versionedGitSpawnerLayer } from "./cached-git-spawner.ts";
import { isolatedEnv } from "./env.ts";
import { initFixtureRepo } from "./git-fixture.ts";
import { inspectionQuiet } from "./globals.ts";
import { openCodeVersion, stubToolContext } from "./tool-context.ts";

type HostContext = Parameters<typeof directorate.effect>[0];

export type ModelMessages = SessionContext["messages"];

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

/** A host fault (`blackbox/faults.ts`), or `hold`: the next admission blocks until released. One is armed at a time. */
export type Fault = HostFault | "hold";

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
  attempts: Attempt[];
  faults: HostFaults;
  /** A fault fired since the last `take`. */
  fired: boolean;
  gate:
    | { entered: Deferred.Deferred<true>; release: Deferred.Deferred<true> }
    | undefined;
  /** The next admission holds, once `gate` is set. */
  held: boolean;
  /** The host's queue, and the session's history as the host projects it. */
  inbox: HostInbox;
  instructions: Instructions;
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

const decodeInboxId = Schema.decodeUnknownOption(InboxIdSchema);

/** The input a stored ship record names, read as the host stores it. */
export const storedInboxOf = (value: Schema.Json | undefined) =>
  Option.getOrUndefined(decodeInboxId(value))?.inbox?.id;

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

  host.sessions.set(sessionID, {
    agent: "build",
    ...record,
    executing: false,
    idle: idleAfter(record?.idle, at),
    outcome,
  });
};

/** Arms `fault` on the session's next admission or ship write, in place of whatever was armed. */
export const arm = (host: Host, sessionID: string, fault: Fault) => {
  host.held = fault === "hold";

  if (fault === "hold") {
    host.faults.armed.delete(sessionID);
  } else {
    host.faults.armed.set(sessionID, fault);
  }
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

const repoVersions = new Map<string, number>();

const repoSpawners = new Map<
  string,
  Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>
>();

const fixtureSpawner = (repo: string, state: string) => {
  const env = {
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: path.join(state, "home"),
    PATH: process.env.PATH,
    XDG_CONFIG_HOME: path.join(state, "home", ".config"),
  };

  return Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* makeFixtureSpawner() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      return ChildProcessSpawner.make((command) =>
        spawner.spawn(
          ChildProcess.isStandardCommand(command) && command.command === "git"
            ? ChildProcess.make(command.command, command.args, {
                ...command.options,
                env: { ...env, ...command.options.env },
                extendEnv: false,
              })
            : command
        )
      );
    })
  ).pipe(
    Layer.provide(
      versionedGitSpawnerLayer(repo, () => String(repoVersions.get(repo) ?? 0))
    )
  );
};

const makeHost = (repo: string): Host => {
  const host: Host = {
    attempts: [],
    faults: hostFaults({
      fired: () => {
        host.fired = true;
      },
    }),
    fired: false,
    gate: undefined,
    held: false,
    inbox: hostInbox({ dedupe: "queued" }),
    instructions: new Map(),
    repo,
    seq: 0,
    sessions: new Map(),
    storage: new Map(),
    warnings: [],
  };

  return host;
};

/** The event, stamped with the caller's clock. */
const stamp = (event: BusEvent) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now) => ({ created: now, ...event }))
  );

/** This host holds nothing but the admissions `hold` arms. */
const immediate: Hold = () => Effect.void;

const configFor = (state: string) =>
  ConfigProvider.fromEnvRecord(
    isolatedEnv(state, path.join(state, "settings.json"))
  );

/** One plugin instance on `host`. It runs on the caller's clock and logger, so its background fibers do too. */
const instance = Effect.fnUntraced(function* instance(
  host: Host,
  config: ConfigProvider.ConfigProvider,
  waits: Queue.Queue<string>,
  drive: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>,
  setup: typeof directorate.effect = directorate.effect
) {
  /** Serves one event per pull, so the plugin asking for the next event means it finished the previous one. */
  const bus = yield* hostEventBus<BusEvent & { created: number }>({
    acknowledgeHeld: false,
    droppable: false,
    hold: Effect.void,
  });

  /** Done once the instance closes: its consumer will pull nothing more. */
  const closed = yield* Deferred.make<true>();

  const registry = hostRegistry<
    RegisteredTool,
    unknown,
    (event: SessionHookEvent) => Effect.Effect<void>
  >({ edits: "applied" });

  const scope = yield* Scope.make();
  const clock = yield* Clock.Clock;

  /** Resolves once the plugin has handled the event, or its instance has closed. */
  const emit = (event: BusEvent) =>
    Effect.gen(function* emitting() {
      const handled = yield* Deferred.make<true>();

      yield* bus.send(yield* stamp(event), () => {
        Deferred.doneUnsafe(handled, Exit.succeed(true));
      });
      yield* Effect.raceFirst(Deferred.await(handled), Deferred.await(closed));
    });

  /** Queues the event without waiting for it. */
  const post = (event: BusEvent) => stamp(event).pipe(Effect.map(bus.post));

  const createdNow = () => ({
    created: DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()),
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
      pendingEarlier: [...host.inbox.queued].filter((id) =>
        host.attempts.some((earlier) => earlier.id === id)
      ),
      seq: tick(host),
      storedInbox: storedInboxOf(
        host.storage.get(`${SHIP_KEY}${item.sessionID}`)
      ),
    };

    host.attempts.push(attempt);

    const { gate } = host;

    if (host.held && gate) {
      host.held = false;
      host.fired = true;
      yield* Deferred.succeed(gate.entered, true);
      yield* Deferred.await(gate.release);
    }

    yield* host.faults.beforeQueue(item.sessionID);

    const { fresh, item: queued } = host.inbox.admit(item);

    if (fresh) {
      yield* post({
        data: { inboxID: item.id, item, sessionID: item.sessionID },
        type: "session.inbox.enqueued",
      });
    }

    attempt.accepted = true;
    yield* host.faults.afterQueue(item.sessionID);

    return queued;
  });

  const ctx = {
    agent: registry.agent,
    app: { version: openCodeVersion },
    command: registry.command,
    event: { subscribe: bus.subscribe },
    location: { directory: host.repo },
    model: { list: () => Effect.succeed({ data: [] }) },
    permission: {
      assert: () => Effect.void,
      hook: registry.hook("permission"),
    },
    rpc: registry.rpc,
    session: {
      context: sessionContext(immediate, host.inbox.messages),
      get: sessionGet(immediate, (sessionID) => {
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
      hook: registry.hook("session"),
      instructions: {
        entry: instructionEntries(host.instructions, immediate),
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
      wait: sessionWait(
        (sessionID) => host.sessions.get(sessionID)?.executing === true,
        { waiting: (sessionID) => Queue.offer(waits, sessionID) }
      ).wait,
    },
    skill: registry.skill,
    storage: storageDouble(host.storage, immediate, {
      refuse: (key, value) => {
        const inbox = storedInboxOf(value);

        return key.startsWith(SHIP_KEY)
          ? host.faults.shipWrite(
              key.slice(SHIP_KEY.length),
              inbox !== undefined &&
                !host.attempts.some(({ id }) => id === inbox)
            )
          : undefined;
      },
      scan: "sorted",
    }),
    tool: { hook: registry.hook("tool"), transform: registry.tool.transform },
  };

  // SAFETY: the controlled host provides every HostContext domain the plugin touches.
  const hostContext = Object.assign(Object.create(null) as HostContext, ctx);

  const spawner = repoSpawners.get(host.repo) ?? Layer.empty;

  yield* setup(hostContext).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.provideService(ConfigProvider.ConfigProvider, config),
    Effect.provide(spawner),
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
  );

  const command = (sessionID: string, text: string) =>
    Effect.suspend(() =>
      runCommand(registry.commands, "directorate-ship", {
        delivery: "queue",
        prompt: { text },
        sessionID: Session.ID.make(sessionID),
      })
    );

  const call = (
    name: string,
    input: ToolInput,
    agent: string,
    sessionID: string
  ) =>
    Effect.suspend(() => {
      const tool = registry.tools.get(name);

      return tool
        ? decodedCall(tool, input, {
            agent,
            id: "c",
            messageID: "m",
            sessionID,
            ...stubToolContext,
          })
        : Effect.die(new Error(`no ${name} tool`));
    });

  /** A model request for the session, as OpenCode assembles it: the hooks may rewrite `messages` in place. */
  const context = (sessionID: string, messages: ModelMessages) => {
    const event = {
      agent: "build",
      messages,
      sessionID,
      system: [],
      tools: {},
    };

    return Effect.forEach(
      registry.hookHandlers("session.context"),
      (hook) => hook(event),
      { discard: true }
    ).pipe(Effect.as(event));
  };

  return {
    bus: { emit: (event: BusEvent) => drive(emit(event)), post },
    call,
    close: Scope.close(scope, Exit.void).pipe(
      Effect.andThen(Deferred.succeed(closed, true))
    ),
    command: (sessionID: string, text: string) =>
      drive(command(sessionID, text)),
    context: (sessionID: string, messages: ModelMessages) =>
      drive(context(sessionID, messages)),
  };
});

export type Instance = Effect.Success<ReturnType<typeof instance>>;

/** Exercises the property host's normal setup and registered tool dispatch with a witness plugin. */
export const withShipHost = <A, E>(
  directory: string,
  setup: typeof directorate.effect,
  use: (host: Instance) => Effect.Effect<A, E>
): Effect.Effect<A, E> =>
  Queue.unbounded<string>().pipe(
    Effect.flatMap((waits) =>
      Effect.acquireUseRelease(
        instance(
          makeHost(directory),
          configFor(directory),
          waits,
          (effect) => effect,
          setup
        ),
        use,
        (host) => host.close
      )
    )
  );

/** Whether every open activation in the process is quiet: nothing asked or told in flight, no actor or Station busy. */
const quiet = inspectionQuiet;

/** Waits until every activation is quiet, twice in a row a macrotask apart (an effect just woken runs in between). */
const quiesced: Effect.Effect<void> = Effect.gen(function* quiesced() {
  for (;;) {
    const before = quiet();
    yield* Effect.promise(() => turn());

    if (before && quiet()) {
      return;
    }
  }
});

/**
 * The plugin on `host`, reloadable. `load` closes the instance before it and returns once the new one has booted and
 * settled; `sweep` moves the clock thirty seconds on (each live ship's own watch fires) and returns once every
 * activation has settled again.
 */
export const plugins = Effect.fnUntraced(function* plugins(
  host: Host,
  state: string
) {
  let current: Instance | undefined;
  const config = configFor(state);
  /** Each `wait` on a session that is executing, which only the caller's timeout ends. */
  const waits = yield* Queue.unbounded<string>();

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

  const untilSettled = (start: Effect.Effect<void>) =>
    drive(start.pipe(Effect.andThen(quiesced)));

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
    load: untilSettled(
      Effect.gen(function* load() {
        const closing = current;
        current = undefined;

        if (closing) {
          yield* closing.close;
        }

        host.faults.restart();
        current = yield* instance(host, config, waits, drive);
      })
    ),
    sweep: untilSettled(TestClock.adjust("30 seconds")),
    /** Nothing waits on a sweep a reload cut short: settling never depends on one instance. */
    wake: Effect.void,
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
  initFixtureRepo(repo);
  writeFileSync(path.join(repo, "src/a.ts"), "export const a = 1\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  writeFileSync(path.join(repo, "src/a.ts"), editSource(0));
  repoVersions.set(repo, 0);
  repoSpawners.set(repo, fixtureSpawner(repo, state));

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
      const kickoff = host.inbox.dequeue();

      if (!kickoff) {
        return yield* Effect.die(new Error("the ship sent no kickoff"));
      }

      host.inbox.append(lead, kickoff);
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
export const dispose = (fixture: Fixture) => {
  repoVersions.delete(fixture.repo);
  repoSpawners.delete(fixture.repo);
  rmSync(fixture.root, { force: true, recursive: true });
};

/** A fresh host for one run: the seed in storage, the lead session, and the reviewed tree. */
export const reset = (fixture: Fixture) => {
  const host = makeHost(fixture.repo);

  if (repoVersions.get(fixture.repo) !== 0) {
    writeFileSync(path.join(fixture.repo, "src/a.ts"), editSource(0));
    repoVersions.set(fixture.repo, 0);
  }

  host.storage.set(`${SHIP_KEY}${fixture.lead}`, structuredClone(fixture.seed));
  host.sessions.set(fixture.lead, { agent: "build" });

  return host;
};

/** Writes edit `n` into the fixture's tree. */
export const edit = (fixture: Fixture, n: number) => {
  if (repoVersions.get(fixture.repo) !== n) {
    writeFileSync(path.join(fixture.repo, "src/a.ts"), editSource(n));
    repoVersions.set(fixture.repo, n);
  }
};
