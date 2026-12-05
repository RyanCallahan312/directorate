// The fake OpenCode host the plugin tests run against, and the activations they build over it. Host state that
// outlives a plugin reload (instruction entries, plugin storage, the inbox, session records) and the state directory are
// module-level, so every activation in a test file shares one StateRoot and one host KV: two Location activations, or
// an activation and the one a reload builds, see the same records. Importing this module registers the hooks that close
// each test's activations, clear that host state, and verify its logs.
import assert from "node:assert/strict";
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
import { after, afterEach } from "node:test";
import {
  setTimeout as delay,
  setImmediate as turn,
} from "node:timers/promises";

import { Agent } from "@opencode/plugin/effect";
import type { Skill } from "@opencode/plugin/effect";
import type {
  SessionContext,
  SessionIdle as IdleEvent,
} from "@opencode/plugin/effect/session";
import { Session } from "@opencode/schema/session";
import type { SessionInbox } from "@opencode/schema/session-inbox";
import { SessionMessage } from "@opencode/schema/session-message";
import {
  Cause,
  Clock,
  ConfigProvider,
  Data,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Function,
  Layer,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect";
import type { Duration, Types } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { SessionIdSchema } from "../src/platform/host-id.ts";
import { inspection } from "../src/platform/mailroom.ts";
import { nodeLayer } from "../src/platform/platform.ts";
import { ServerLease } from "../src/records/lease.ts";
import { StateRoot } from "../src/records/state-root.ts";
import type { SettingsView, WriteResult } from "../src/rpc.ts";
import { isolatedEnv } from "./env.ts";
import { stubToolContext } from "./fixtures.ts";
import { initFixtureRepo, repoTemplate } from "./git-fixture.ts";
import { runPromise, runPromiseExit, verifyLogs } from "./logs.ts";

export const present = <T>(value: T | null | undefined): T => {
  assert.ok(value !== undefined && value !== null, "expected a value");

  return value;
};

export const runEach = <T>(
  items: readonly T[],
  fn: (item: T) => Promise<void>
): Promise<void> =>
  runPromise(
    Effect.forEach(items, (item) => Effect.promise(() => fn(item)), {
      discard: true,
    })
  );

export const state = mkdtempSync(path.join(tmpdir(), "directorate-state-"));

// A global file inside a project's .opencode (as with OPENCODE_CONFIG_DIR=~/.opencode): <state>/home has no project file.
export const home = path.join(state, "home");
export const globalSettings = path.join(home, ".opencode", "directorate.json");

export const stateConfig = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord(isolatedEnv(state, globalSettings))
);

// Every root the plugin resolves from that environment lies in the temporary directory.
for (const root of await runPromise(
  Effect.gen(function* resolvedRoots() {
    return [yield* StateRoot, ...(yield* ServerLease).roots];
  }).pipe(
    Effect.provide(
      ServerLease.layer.pipe(
        Layer.provideMerge(StateRoot.layer),
        Layer.provide(nodeLayer),
        Layer.provide(stateConfig)
      )
    )
  )
)) {
  assert.ok(
    path.resolve(root).startsWith(path.resolve(tmpdir())),
    `${root} is outside the temporary directory`
  );
}

export const { default: plugin } = await import("../src/index.ts");

export type HostContext = Parameters<typeof plugin.effect>[0];

export type CommandEditor = Parameters<
  Parameters<HostContext["command"]["transform"]>[0]
>[0];

export type CommandDefinition = Parameters<CommandEditor["add"]>[0];

export type SubmittedPrompt = Parameters<HostContext["session"]["prompt"]>[0];

export type SyntheticPrompt = Parameters<
  HostContext["session"]["synthetic"]
>[0];

export type CommandInvocation = Parameters<CommandDefinition["execute"]>[0];

export const { default: tuiPlugin } = await import("../src/tui.ts");
export const { DirectorateRpc } = await import("../src/rpc.ts");

export const dirs: string[] = [state];
export const scopes: Scope.Closeable[] = [];

/** Settles as each test ends, before its plugins close; a new one waits for the next test. */
let ending = Promise.withResolvers<true>();

/**
 * Waits for `held`, a read, write, admission, or event a test holds, or for the test's end, whichever is first: a test
 * whose assertion failed before it let go leaves nothing held, so closing its plugins never waits out a real cap.
 */
export const releasable = <A>(held: Promise<A>) =>
  Promise.race([held, ending.promise]);

/** `releasable` for an Effect: `held`, or the test's end, whichever is first. */
export const orTestEnd = <A, E, R>(held: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(
    held,
    Effect.promise(() => ending.promise)
  );

// Each test closes its plugins, so no earlier review's watch or event consumer runs into a later test's seals. What the
// test still holds goes first, however it ended.
afterEach(async () => {
  ending.resolve(true);

  await runPromise(
    Effect.forEach(scopes.splice(0), (scope) => Scope.close(scope, Exit.void), {
      discard: true,
    })
  );

  ending = Promise.withResolvers<true>();
});

// Global settings apply to every repository: no test leaves them for the next.
afterEach(() => rmSync(home, { force: true, recursive: true }));

// No actor of any activation a test built may drop an event: a dead letter is a protocol bug. Counted process-wide, so
// the closing of a test's plugins counts toward it too.
let { deadLetters: deadLettersBefore } = inspection();

afterEach(() => {
  const { deadLetters } = inspection();
  const dropped = deadLetters - deadLettersBefore;
  deadLettersBefore = deadLetters;
  assert.equal(dropped, 0, `${dropped} dead letters`);
});

// After the plugins close, so their last logs count toward the test that ran them.
afterEach(verifyLogs);

after(() => {
  for (const d of dirs) {
    rmSync(d, { force: true, recursive: true });
  }
});

const repoDir = (): string => {
  const dir = realpathSync(
    mkdtempSync(path.join(tmpdir(), "directorate-repo-"))
  );

  dirs.push(dir);

  return dir;
};

export const repo = repoTemplate(repoDir, (dir) => {
  const g = (...a: string[]) =>
    execFileSync("git", ["-C", dir, ...a], { stdio: "pipe" });

  initFixtureRepo(dir);
  mkdirSync(path.join(dir, "src"));
  writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1\n");
  writeFileSync(path.join(dir, "src/b.ts"), "export const b = 1\n");
  g("add", ".");
  g("commit", "-qm", "init");
  writeFileSync(
    path.join(dir, "src/a.ts"),
    "export const a = 2\nexport const div = (x: number, y: number) => x / y\n"
  );
  writeFileSync(path.join(dir, "src/b.ts"), "export const b = 2\n");
});

export interface BusEvent {
  created?: number;
  data: object;
  type: string;
}

/** The host dropped the plugin's event subscription. */
class SubscriptionDropped extends Data.TaggedError("SubscriptionDropped") {}

/** Serves one event per pull, so the plugin asking for the next event means it finished the previous one. */
export const eventBus = (now: () => number) => {
  const queue = Effect.runSync(
    Queue.unbounded<{
      event: BusEvent & { created: number };
      handled: Deferred.Deferred<true>;
    }>()
  );

  let current: Deferred.Deferred<true> | undefined;

  let gate:
    | { entered: Deferred.Deferred<true>; release: Deferred.Deferred<true> }
    | undefined;

  /** Fails the subscription that is waiting for its next event, as a dropped connection to the host would. */
  let dropped = Deferred.makeUnsafe<true>();

  return {
    /** The host drops the plugin's subscription; events emitted from now on wait for the next one. */
    drop: () => {
      Effect.runSync(Deferred.succeed(dropped, true));
    },
    /** Resolves once the plugin has handled the event. */
    emit: (event: BusEvent) =>
      runPromise(
        Effect.gen(function* emit() {
          const handled = yield* Deferred.make<true>();
          yield* Queue.offer(queue, {
            event: { created: now(), ...event },
            handled,
          });
          yield* Deferred.await(handled);
        })
      ),
    holdNext: () => {
      const entered = Deferred.makeUnsafe<true>();
      const release = Deferred.makeUnsafe<true>();
      gate = { entered, release };

      return {
        entered: runPromise(Deferred.await(entered)),
        release: () => Effect.runSync(Deferred.succeed(release, true)),
      };
    },
    post: (event: BusEvent) => {
      Queue.offerUnsafe(queue, {
        event: { created: now(), ...event },
        handled: Deferred.makeUnsafe<true>(),
      });
    },
    subscribe: ({ types }: { types?: readonly string[] } = {}) =>
      Stream.fromEffectRepeat(
        Effect.gen(function* subscribe() {
          if (current) {
            yield* Deferred.succeed(current, true);
          }

          const next = yield* Effect.raceFirst(
            Queue.take(queue),
            Deferred.await(dropped).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  dropped = Deferred.makeUnsafe<true>();
                })
              ),
              Effect.andThen(Effect.fail(new SubscriptionDropped()))
            )
          );

          current = next.handled;

          if (gate) {
            const { entered, release } = gate;
            gate = undefined;
            yield* Deferred.succeed(entered, true);
            yield* orTestEnd(Deferred.await(release));
          }

          return next.event;
        })
      ).pipe(Stream.filter((event) => !types || types.includes(event.type))),
  };
};

let uid = 0;

/** A permission rule's denial, as the host reports it. */
export class Denied extends Data.TaggedError("Denied")<{ message: string }> {}

export const SessionNotFound = Schema.TaggedStruct("Session.NotFoundError", {
  sessionID: Schema.String,
});

/** Host state that outlives a plugin reload: instruction entries per session, and each child session's parent. */
export const entries = new Map<string, Map<string, string>>();
export const parents = new Map<string, string>();

/** Sessions whose instruction-entry writes the host refuses, while a test leaves them here. */
export const failingEntries = new Set<string>();

/** Each session's agent, which the host records when the session is created. */
export const sessionAgents = new Map<string, string>();
export const movedSessions = new Map<string, string>();

/** OpenCode persists plugin storage across reloads and shares it across locations. */
export const storage = new Map<string, Schema.Json>();

/** Each storage key the plugin read, so a test can show what a sweep left alone. */
export const storageReads: string[] = [];

export type InboxItem = SessionInbox.User | SessionInbox.Synthetic;

/** The host's queue outlives a plugin reload. */
export const inbox: InboxItem[] = [];

/** Whether the host already holds this ID, queued or promoted: the first admission of an ID wins. */
export const admitted = (id: string | undefined) =>
  inbox.some((item) => item.id === id);

/** Each session's history as the host projects it: promoted inputs, and a marker for every turn that settled. */
export const projected = new Map<string, (InboxItem | SessionMessage.Idle)[]>();

export const projectInput = (item: InboxItem) => {
  const items = projected.get(item.sessionID) ?? [];

  if (!items.some(({ id }) => id === item.id)) {
    projected.set(item.sessionID, [...items, item]);
  }
};

/** What the host records of a session beyond its agent and parent. */
export const sessionRecords = new Map<
  string,
  Partial<Pick<Session.Info, "outcome" | "revert">> & {
    time: Partial<Session.Info["time"]>;
  }
>();

/** Sessions the host is executing right now, whatever their recorded times say. */
export const executing = new Set<string>();

/** `session.wait` calls blocked on an executing session, until the caller's timeout interrupts them. */
let waitsBlocked = 0;

/** How many `session.wait` calls are blocked on an executing session now. */
export const blockedWaits = () => waitsBlocked;

/** Whether every open activation in the process is quiet: nothing asked or told in flight, no actor or Station busy. */
export const quiet = () =>
  [...inspection().settled.values()].every((probe) => probe());

/**
 * Resolves once every activation is quiet, twice in a row a macrotask apart (an effect a timer or an event just woke
 * runs in between). A check of an executing session waits out its timeout: `adjust` moves a virtual clock past it.
 */
export const settled = async (
  adjust?: (duration: Duration.Input) => Promise<void>
): Promise<void> => {
  if (quiet()) {
    await delay(1);

    if (quiet()) {
      return;
    }
  }

  if (adjust && blockedWaits()) {
    await adjust("250 millis");
  }

  await delay(1);

  return settled(adjust);
};

/** False once `left` turns of the event loop have passed. */
const turns = async (left: number): Promise<boolean> => {
  if (left === 0) {
    return false;
  }

  await turn();

  return turns(left - 1);
};

/** Whether `promise` has settled within `hops` turns of the event loop: no real time is waited for. */
const settledWithin = (promise: Promise<unknown>, hops = 100) => {
  const settling = async () => {
    await Promise.allSettled([promise]);

    return true;
  };

  return Promise.race([settling(), turns(hops)]);
};

/**
 * Moves `adjust`'s virtual clock on by `step` until `promise` settles, at most `steps` times, and returns it. Work that
 * waits on the clock (a deadline registered as the work reached it) is waited for by its own outcome, never by a real
 * delay: a step moves the clock only once the event loop has gone quiet without the work settling.
 */
export const settleOnClock = async <A>(
  promise: Promise<A>,
  adjust: (duration: Duration.Input) => Promise<void>,
  step: Duration.Input,
  steps = 3
): Promise<A> => {
  if (steps === 0 || (await settledWithin(promise))) {
    return promise;
  }

  await adjust(step);

  return settleOnClock(promise, adjust, step, steps - 1);
};

/**
 * How many whole seconds `adjust`'s virtual clock moved, one at a time, before `promise` settled (at most `most`, then
 * the promise is still pending): what a bound the work keeps on the test clock is, to the second.
 */
export const secondsToSettle = async (
  promise: Promise<unknown>,
  adjust: (duration: Duration.Input) => Promise<void>,
  most: number,
  moved = 0
): Promise<number> => {
  if (moved === most || (await settledWithin(promise))) {
    return moved;
  }

  await adjust("1 second");

  return secondsToSettle(promise, adjust, most, moved + 1);
};

afterEach(() => {
  storage.clear();
  storageReads.length = 0;
  inbox.length = 0;
  projected.clear();
  sessionRecords.clear();
  executing.clear();
});

export type JsonPrimitive = string | number | boolean | null | undefined;

export interface ToolInput {
  [key: string]:
    | JsonPrimitive
    | ToolInput
    | readonly (JsonPrimitive | ToolInput)[];
}

export interface ToolContext extends Pick<
  typeof stubToolContext,
  "tool" | "progress"
> {
  agent: string;
  id: string;
  messageID: string;
  sessionID: string;
}

export interface RegisteredTool {
  execute: (
    input: ToolInput,
    context: ToolContext
  ) => Effect.Effect<{ content: string }, Error>;
  input: Schema.Codec<ToolInput, ToolInput>;
  name: string;
}

export interface SessionHookEvent {
  agent?: string;
  messages?: SessionContext["messages"];
  sessionID: string;
  system: { text: string }[];
  tools: Record<string, Record<string, never>>;
}

export interface PermissionHookEvent {
  action: string;
  agent?: string | undefined;
  effect?: string;
  message?: string;
  resources: string[] | null;
  sessionID: string;
}

export interface ToolBeforeEvent {
  agent: string;
  id: string;
  input: {
    agent?: string;
    description?: string | undefined;
    model?: string;
    prompt?: string;
    sessionID?: string;
  } | null;
  messageID?: string;
  sessionID: string;
  tool: string;
}

export interface ToolAfterEvent {
  error?: { message: string };
  id: string;
  /** Absent when the tool failed (status "error"). */
  result?: {
    content?: string;
    metadata:
      | { metadata: { sessionID: string; status: string } }
      | { sessionID: string; status: string };
  };
  sessionID: string;
  status: string;
  tool: string;
}

export interface Hooks {
  "permission.evaluate"?: (event: PermissionHookEvent) => Promise<void>;
  "session.compaction"?: (event: SessionHookEvent) => Promise<void>;
  "session.context"?: (event: SessionHookEvent) => Promise<void>;
  "session.experimental.idle"?: (event: IdleEvent) => Promise<void>;
  "session.generate"?: (event: SessionHookEvent) => Promise<void>;
  "tool.execute.after"?: (event: ToolAfterEvent) => Promise<void>;
  "tool.execute.before"?: (event: ToolBeforeEvent) => Promise<void>;
}

export type RpcMethodInput =
  | { previous?: ToolInput; scope: string; settings: ToolInput }
  | undefined;

export type RpcMethodOutput = SettingsView | WriteResult;

export interface RpcError {
  message: string;
  type: string;
}

export interface RpcHandlerContext {
  error: (type: string, message: string) => RpcError;
}

export type RpcHandler = (
  input: RpcMethodInput,
  context: RpcHandlerContext
) => Effect.Effect<RpcMethodOutput, RpcError>;

export type RpcHandlerMap = Record<string, RpcHandler>;

export interface TestRpcClient {
  rpc: (
    def: typeof DirectorateRpc
  ) => Record<string, (input: RpcMethodInput) => Promise<RpcMethodOutput>>;
}

export const sealOf = (out: string): string => {
  const seal =
    /(?:Containment sealed|Resumed containment) `(?<seal>directorate-[^`]+)`/u.exec(
      out
    )?.groups?.seal;

  assert.ok(seal, out);

  return seal;
};

export const permissionEvent = (
  agent: string | undefined,
  action: string,
  resource: string
): PermissionHookEvent => ({
  action,
  agent,
  effect: "allow",
  resources: [resource],
  sessionID: "ses_primary",
});

/** One plugin instance. Session ids are unique per harness (real ones are), unless `ids` shares them across a reload. */
export const harness = async (
  dir: string,
  ids?: string,
  run = runPromise,
  deny: (request: { action: string; resources: string[] }) => boolean = () =>
    false,
  existing?: { agent: Types.DeepMutable<Agent.Info>; skill: Skill.Info },
  commandsLayer:
    | Layer.Layer<ChildProcessSpawner>
    | Layer.Layer<never> = Layer.empty
) => {
  const tag = ids ?? `h${(uid += 1)}`;
  const S = (name: string) => SessionIdSchema.make(`ses_${name}-${tag}`);
  const tools = new Map<string, RegisteredTool>();
  const hooks: Hooks = {};
  const asserted: string[] = [];
  const requests: { action: string; resources: string[] }[] = [];
  const interrupted: string[] = [];
  const notices: string[] = [];
  const notified = Deferred.makeUnsafe<string>();
  const rpcs = new Map<string, RpcHandlerMap>();
  const commands = new Map<string, CommandDefinition>();
  const agents = new Map<string, Types.DeepMutable<Agent.Info>>();
  const skills = new Map<string, Skill.Info>();

  if (existing) {
    agents.set(existing.agent.id, structuredClone(existing.agent));
    skills.set(existing.skill.id, structuredClone(existing.skill));
  }

  const prompts: SubmittedPrompt[] = [];
  const synthetics: SyntheticPrompt[] = [];
  const checkpoints = new Map<string, SessionMessage.CompactionCompleted>();
  const deleted = new Set<string>();
  // The host stamps events and messages with its clock, which a test may have made virtual.
  const clock = await run(Clock.Clock);
  const now = () => clock.currentTimeMillisUnsafe();
  const bus = eventBus(now);

  const inboxEntry = (
    sessionID: Session.ID,
    id = SessionMessage.ID.create()
  ) => ({
    id,
    sessionID,
    time: { created: DateTime.makeUnsafe(now()) },
  });

  let promptFailure: Error | undefined;
  const finishOnWait = new Map<string, () => void>();

  /** Runs inside each admission, once the host queued the input and before `prompt` or `synthetic` returns. */
  let duringAdmission:
    | ((input: SubmittedPrompt | SyntheticPrompt) => Promise<void>)
    | undefined;

  const admitting = (input: SubmittedPrompt | SyntheticPrompt) =>
    Effect.promise(() =>
      releasable(duringAdmission?.(input) ?? Promise.resolve())
    );

  /** Runs before each read of a session's record, and holds the read until it resolves. */
  let beforeGet: ((sessionID: string) => Promise<void>) | undefined;

  /** Runs before each read of a session's instruction entries, and holds the read until it resolves. */
  let beforeEntries: ((sessionID: string) => Promise<void>) | undefined;

  /** Runs before each plugin-storage read, and holds the read until it resolves. */
  let beforeStorageGet: ((key: string) => Promise<void>) | undefined;

  /** Runs before each plugin-storage write, and holds the write until it resolves. */
  let beforeSet:
    | ((key: string, value: Schema.Json) => Promise<void>)
    | undefined;

  const enqueue = (item: InboxItem) => {
    const held = inbox.find(({ id }) => id === item.id);

    if (held) {
      return held;
    }

    inbox.push(item);
    bus.post({
      data: { inboxID: item.id, item, sessionID: item.sessionID },
      type: "session.inbox.enqueued",
    });

    return item;
  };

  const ctx = {
    agent: {
      transform: (register: Parameters<HostContext["agent"]["transform"]>[0]) =>
        Effect.sync(() =>
          register({
            default: Function.constVoid,
            get: (id) => agents.get(id),
            list: () => [...agents.values()],
            remove: Function.constVoid,
            update: (id, update) => {
              const agent =
                agents.get(id) ?? Agent.Info.default(Agent.ID.make(id));

              update(agent);
              agents.set(id, agent);
            },
          })
        ),
    },
    app: { version: "2.4.5" },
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
    location: { directory: dir },
    model: {
      list: () =>
        Effect.succeed({
          data: [
            {
              enabled: true,
              id: "alpha",
              name: "Alpha",
              providerID: "prov",
              variants: [{ id: "high" }, { id: "xhigh" }],
            },
            {
              enabled: true,
              id: "beta",
              name: "Beta",
              providerID: "prov",
              variants: [],
            },
            {
              enabled: false,
              id: "off",
              name: "Off",
              providerID: "prov",
              variants: [],
            },
          ],
        }),
    },
    permission: {
      assert: (request: {
        action: string;
        agent: string;
        resources: string[];
      }) => {
        asserted.push(`${request.agent}:${request.action}`);
        requests.push({
          action: request.action,
          resources: request.resources,
        });

        return deny(request)
          ? Effect.fail(
              new Denied({
                message: `${request.action} denied by a permission rule`,
              })
            )
          : Effect.void;
      },
      hook: (
        name: "evaluate",
        handler: (event: PermissionHookEvent) => Effect.Effect<void>
      ) =>
        Effect.sync(() => {
          hooks[`permission.${name}`] = (event: PermissionHookEvent) =>
            run(handler(event));
        }),
    },
    rpc: {
      register: (def: { id: string }, handlers: RpcHandlerMap) =>
        Effect.sync(() => {
          rpcs.set(def.id, handlers);

          return { events: { emit: () => Effect.void } };
        }),
    },
    session: {
      context: ({ sessionID }: { sessionID: string }) =>
        Effect.sync(() => {
          const checkpoint = checkpoints.get(sessionID);

          const messages = (projected.get(sessionID) ?? []).map((entry) =>
            entry.type === "idle"
              ? entry
              : {
                  ...entry.payload,
                  id: entry.id,
                  time: entry.time,
                  type: entry.type,
                }
          );

          return checkpoint ? [checkpoint, ...messages] : messages;
        }),
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.suspend(() => {
          const hold = beforeGet;

          return hold === undefined
            ? Effect.void
            : Effect.promise(() => releasable(hold(sessionID)));
        }).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              deleted.has(sessionID)
                ? Effect.fail(SessionNotFound.make({ sessionID }))
                : Effect.succeed({
                    agent: sessionAgents.get(sessionID),
                    id: sessionID,
                    location: {
                      directory: movedSessions.get(sessionID) ?? dir,
                    },
                    parentID: parents.get(sessionID),
                    time: {},
                    ...sessionRecords.get(sessionID),
                  })
            )
          )
        ),
      hook: (
        name: "compaction" | "context" | "generate" | "experimental.idle",
        handler: (event: SessionHookEvent | IdleEvent) => Effect.Effect<void>
      ) =>
        Effect.sync(() => {
          const earlier =
            name === "experimental.idle" ? undefined : hooks[`session.${name}`];

          hooks[`session.${name}`] = async (
            event: SessionHookEvent | IdleEvent
          ) => {
            if ("system" in event) {
              await earlier?.(event);
            }

            await run(handler(event));
          };
        }),
      instructions: {
        entry: {
          list: ({ sessionID }: { sessionID: string }) =>
            Effect.suspend(() => {
              const hold = beforeEntries;

              return hold === undefined
                ? Effect.void
                : Effect.promise(() => releasable(hold(sessionID)));
            }).pipe(
              Effect.andThen(
                Effect.sync(() =>
                  [...(entries.get(sessionID) ?? [])].map(([key, value]) => ({
                    key,
                    value,
                  }))
                )
              )
            ),
          put: ({
            sessionID,
            key,
            value,
          }: {
            key: string;
            sessionID: string;
            value: string;
          }) =>
            failingEntries.has(sessionID)
              ? Effect.fail(
                  new Denied({
                    message: `the host refused ${key} for ${sessionID}`,
                  })
                )
              : Effect.sync(() => {
                  const map =
                    entries.get(sessionID) ?? new Map<string, string>();

                  entries.set(sessionID, map);
                  map.set(key, value);
                }),
          remove: ({ sessionID, key }: { key: string; sessionID: string }) =>
            Effect.sync(() => {
              entries.get(sessionID)?.delete(key);
            }),
        },
      },
      interrupt: ({ sessionID }: { sessionID: string }) =>
        Effect.sync(() => {
          interrupted.push(sessionID);
        }),
      prompt: (input: SubmittedPrompt) =>
        Effect.suspend(() => {
          const error = promptFailure;
          promptFailure = undefined;

          return error
            ? Effect.fail(error)
            : Effect.sync(() => {
                const {
                  delivery = "queue",
                  files,
                  id,
                  metadata,
                  sessionID,
                  text,
                } = input;

                const item: SessionInbox.User = {
                  ...inboxEntry(sessionID, id),
                  delivery,
                  payload: {
                    files: files?.map((file) =>
                      "uri" in file
                        ? {
                            data: "",
                            mime: "text/plain",
                            source: { type: "uri", uri: file.uri },
                          }
                        : file
                    ),
                    metadata,
                    text,
                  },
                  type: "user",
                };

                prompts.push(input);

                return enqueue(item);
              }).pipe(Effect.tap(() => admitting(input)));
        }),
      synthetic: (input: SyntheticPrompt) =>
        Effect.sync(() => {
          const {
            text,
            description,
            delivery = "steer",
            id,
            metadata,
            sessionID,
          } = input;

          const item: SessionInbox.Synthetic = {
            ...inboxEntry(sessionID, id),
            delivery,
            payload: { description, metadata, text },
            type: "synthetic",
          };

          if (!admitted(id)) {
            synthetics.push(input);
            notices.push(text);
          }

          return enqueue(item);
        }).pipe(
          Effect.tap(() => admitting(input)),
          Effect.tap(() => Deferred.succeed(notified, input.text))
        ),
      wait: ({ sessionID }: { sessionID: string }) =>
        Effect.suspend(() => {
          finishOnWait.get(sessionID)?.();
          finishOnWait.delete(sessionID);

          if (!executing.has(sessionID)) {
            return Effect.void;
          }

          waitsBlocked += 1;

          return Effect.never.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                waitsBlocked -= 1;
              })
            )
          );
        }),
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
            remove: Function.constVoid,
            update: Function.constVoid,
          })
        ),
    },
    storage: {
      get: (key: string) =>
        Effect.suspend(() => {
          const hold = beforeStorageGet;

          return hold === undefined
            ? Effect.void
            : Effect.promise(() => releasable(hold(key)));
        }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              storageReads.push(key);

              return structuredClone(storage.get(key));
            })
          )
        ),
      remove: (key: string) =>
        Effect.sync(() => {
          storage.delete(key);
        }),
      scan: ({ prefix }: { prefix: string }) =>
        Effect.sync(() => ({
          entries: [...storage].flatMap(([key, value]) =>
            key.startsWith(prefix) ? [{ key, value }] : []
          ),
        })),
      set: (key: string, value: Schema.Json) =>
        Effect.suspend(() => {
          const hold = beforeSet;

          return hold === undefined
            ? Effect.void
            : Effect.promise(() => releasable(hold(key, value)));
        }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              storage.set(key, structuredClone(value));
            })
          )
        ),
    },
    tool: {
      hook: (
        name: "execute.after" | "execute.before",
        handler: (
          event: ToolBeforeEvent | ToolAfterEvent
        ) => Effect.Effect<void>
      ) =>
        Effect.sync(() => {
          if (name === "execute.before") {
            hooks["tool.execute.before"] = (event: ToolBeforeEvent) =>
              run(handler(event));
          } else {
            hooks["tool.execute.after"] = (event: ToolAfterEvent) =>
              run(handler(event));
          }
        }),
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

  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  // SAFETY: test harness provides every HostContext domain that the plugin touches.
  const hostContext = Object.assign(Object.create(null) as HostContext, ctx);
  await run(
    plugin
      .effect(hostContext)
      .pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provide(Layer.merge(stateConfig, commandsLayer))
      )
  );

  const call = (
    name: string,
    input: ToolInput,
    agent = "directorate_liaison",
    session = "lead",
    runTool = run
  ) => {
    const tool = present(tools.get(name));

    return runTool(
      Schema.decodeEffect(tool.input)(input).pipe(
        Effect.flatMap((decoded) =>
          tool.execute(decoded, {
            agent,
            id: "c",
            messageID: "m",
            sessionID: S(session),
            ...stubToolContext,
          })
        )
      )
    );
  };

  const createSession = async (
    session: string,
    agent: string,
    parent?: string,
    title?: string
  ) => {
    const sessionID = S(session);
    const parentID = parent === undefined ? undefined : S(parent);

    sessionAgents.set(sessionID, agent);

    if (parentID !== undefined) {
      parents.set(sessionID, parentID);
    }

    await bus.emit({
      data: { agent, parentID, sessionID, title },
      type: "session.created",
    });
  };

  /** As the subagent tool does: the before-hook, then the child session's creation (titled by the description); returns the after-hook. */
  const launch = async (
    callId: string,
    agent: string,
    prompt: string,
    child: string,
    st: "running" | "completed" | "failed",
    description?: string
  ) => {
    const event: ToolBeforeEvent = {
      agent: "directorate_liaison",
      id: callId,
      input: { agent, description, prompt },
      sessionID: S("lead"),
      tool: "subagent",
    };

    await present(hooks["tool.execute.before"])(event);
    await createSession(child, agent, "lead", event.input?.description);

    return () =>
      present(hooks["tool.execute.after"])({
        id: callId,
        result: {
          content: `<subagent sessionID="${S(child)}" state="${st}">`,
          metadata: { metadata: { sessionID: S(child), status: st } },
        },
        sessionID: S("lead"),
        status: "completed",
        tool: "subagent",
      });
  };

  const followUp = async (
    id: string,
    agent: string,
    child: string,
    prompt: string
  ) => {
    const sessionID = S(child);

    const event: ToolBeforeEvent = {
      agent: "directorate_liaison",
      id,
      input: { agent, description: "again", prompt, sessionID },
      sessionID: S("lead"),
      tool: "subagent",
    };

    await present(hooks["tool.execute.before"])(event);
    const data = { inboxID: SessionMessage.ID.create(), sessionID };

    return {
      deliver: () => bus.emit({ data, type: "session.inbox.delivered" }),
      enqueue: () =>
        bus.emit({
          data: {
            ...data,
            item: { payload: { text: event.input?.prompt }, type: "user" },
          },
          type: "session.inbox.enqueued",
        }),
      projectDelivery: () =>
        projectInput({
          ...inboxEntry(Session.ID.make(sessionID), data.inboxID),
          delivery: "queue",
          payload: { text: present(event.input?.prompt) },
          type: "user",
        }),
      returned: () =>
        present(hooks["tool.execute.after"])({
          id,
          result: { metadata: { sessionID, status: "running" } },
          sessionID: S("lead"),
          status: "completed",
          tool: "subagent",
        }),
    };
  };

  /** As the TUI's promise client: input decoded by the method's schema, JSON back, a failure thrown as { type, message }. */
  const client: TestRpcClient = {
    rpc: (def) =>
      Object.fromEntries(
        Object.entries(def.methods).map(([name, method]) => [
          name,
          async (input: RpcMethodInput) => {
            const validated = await method.input["~standard"].validate(input);

            if (validated.issues) {
              throw new Error(
                validated.issues.map((issue) => issue.message).join("; ")
              );
            }

            const handlers = present(rpcs.get(def.id));
            const handler = present(handlers[name]);

            const exit = await runPromiseExit(
              handler(validated.value, {
                error: (type, message) => ({
                  message,
                  type,
                }),
              })
            );

            if (Exit.isFailure(exit)) {
              throw Cause.squash(exit.cause);
            }

            return structuredClone(exit.value);
          },
        ])
      ),
  };

  const idle = (session = "lead", background: IdleEvent["background"] = []) =>
    present(hooks["session.experimental.idle"])({
      background,
      sessionID: Session.ID.make(S(session)),
    });

  /**
   * What the host records when an execution starts or settles, without telling the plugin. As OpenCode projects it, a
   * start takes this millisecond, and an end lands past the previous end, even within one millisecond.
   */
  const projectOutcome = (
    outcome: "started" | "succeeded" | "interrupted" | "failed",
    session = "lead"
  ) => {
    const sessionID = S(session);
    const at = DateTime.makeUnsafe(now());
    const previous = sessionRecords.get(sessionID);

    if (outcome === "started") {
      executing.add(sessionID);
      sessionRecords.set(sessionID, {
        ...previous,
        time: { ...previous?.time, busy: at },
      });
    } else {
      const last = previous?.time.idle;

      const ended =
        last && DateTime.toEpochMillis(last) >= DateTime.toEpochMillis(at)
          ? DateTime.add(last, { milliseconds: 1 })
          : at;

      executing.delete(sessionID);
      sessionRecords.set(sessionID, {
        ...previous,
        outcome,
        time: { ...previous?.time, idle: ended },
      });
      projected.set(sessionID, [
        ...(projected.get(sessionID) ?? []),
        SessionMessage.Idle.make({
          id: SessionMessage.ID.create(),
          outcome,
          time: { created: at },
          type: "idle",
        }),
      ]);
    }

    return DateTime.toEpochMillis(at);
  };

  const execution = (outcome: "started" | "succeeded", session = "lead") =>
    bus.emit({
      created: projectOutcome(outcome, session),
      data: { sessionID: S(session) },
      type: `session.execution.${outcome}`,
    });

  const modelContext = async (
    sessionID: string,
    hook: "context" | "compaction" = "context"
  ) => {
    const history = await run(ctx.session.context({ sessionID }));

    const messages: SessionContext["messages"] = history.flatMap((item) => {
      if (item.type === "idle") {
        return [];
      }

      const text =
        item.type === "compaction"
          ? `<conversation-checkpoint>\n<summary>${item.summary}</summary>\n</conversation-checkpoint>`
          : item.text;

      if (!text) {
        return [];
      }

      return [
        item.metadata === undefined
          ? { content: [{ text, type: "text" }], id: item.id, role: "user" }
          : {
              content: [{ text, type: "text" }],
              id: item.id,
              metadata: item.metadata,
              role: "user",
            },
      ];
    });

    await present(hooks[`session.${hook}`])({
      agent: "build",
      messages,
      sessionID,
      system: [],
      tools: {},
    });

    return messages;
  };

  /** Promotes an input into the session's history; unless `told` is false, the plugin hears of the delivery. */
  const promote = (item: InboxItem, told = true) => {
    projectInput(item);

    return told
      ? bus.emit({
          data: { inboxID: item.id, sessionID: item.sessionID },
          type: "session.inbox.delivered",
        })
      : Promise.resolve();
  };

  const projectLatest = (session = "lead", told = true) => {
    const sessionID = S(session);

    const item = present(
      inbox.findLast((entry) => entry.sessionID === sessionID)
    );

    return { delivery: promote(item, told), id: item.id };
  };

  /** A background subagent's completion notice, queued for its parent. */
  const notice = async (child: string, session = "lead") => {
    const sessionID = Session.ID.make(S(session));

    const item: SessionInbox.Synthetic = {
      ...inboxEntry(sessionID),
      delivery: "queue",
      payload: {
        metadata: { childID: S(child), source: "subagent" },
        text: `${child} finished.`,
      },
      type: "synthetic",
    };

    inbox.push(item);
    await bus.emit({
      data: { inboxID: item.id, item, sessionID },
      type: "session.inbox.enqueued",
    });

    return item;
  };

  return {
    S,
    agents,
    asserted,
    /** Holds each read of a session's instruction entries until `fn` resolves; none restores immediate reads. */
    beforeEntries: (fn?: (sessionID: string) => Promise<void>) => {
      beforeEntries = fn;
    },
    /** Holds each read of a session's record until `fn` resolves; none restores immediate reads. */
    beforeGet: (fn?: (sessionID: string) => Promise<void>) => {
      beforeGet = fn;
    },
    /** Holds each plugin-storage write until `fn` resolves; none restores immediate writes. */
    beforeSet: (fn?: (key: string, value: Schema.Json) => Promise<void>) => {
      beforeSet = fn;
    },
    /** Holds each plugin-storage read until `fn` resolves; none restores immediate reads. */
    beforeStorageGet: (fn?: (key: string) => Promise<void>) => {
      beforeStorageGet = fn;
    },
    /** What this activation was built from, so `reload` can build its successor the same way. */
    built: { commandsLayer, deny, dir, existing, ids: tag, run },
    bus,
    call,
    client,
    commands,
    compactHistory: (sessionID: string, summary: string) => {
      projected.delete(sessionID);

      checkpoints.set(
        sessionID,
        SessionMessage.CompactionCompleted.make({
          id: SessionMessage.ID.create(),
          reason: "auto",
          status: "completed",
          summary,
          time: { created: DateTime.nowUnsafe() },
          type: "compaction",
        })
      );
    },
    completeOnWait: (session: string) => {
      finishOnWait.set(S(session), () => projectOutcome("succeeded", session));
    },
    createSession,
    deleteSession: (session: string) => {
      const sessionID = S(session);
      deleted.add(sessionID);

      return bus.emit({ data: { sessionID }, type: "session.deleted" });
    },
    deliver: async (session = "lead") => {
      const sessionID = S(session);
      const { delivery, id } = projectLatest(session);
      await delivery;

      const messages = await modelContext(sessionID);

      return messages
        .find((message) => message.id === id)
        ?.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
    },
    /** Runs `fn` inside each later admission, as a host that assembles a request before `prompt` returns would. */
    duringAdmission: (
      fn?: (input: SubmittedPrompt | SyntheticPrompt) => Promise<void>
    ) => {
      duringAdmission = fn;
    },
    execution,
    finish: async (
      session = "lead",
      background: IdleEvent["background"] = []
    ) => {
      await idle(session, background);
      await execution("succeeded", session);
    },
    followUp,
    hooks,
    idle,
    interrupted,
    launch,
    modelContext,
    move: (directory: string) => {
      const sessionID = S("lead");
      movedSessions.set(sessionID, directory);

      return bus.emit({
        data: { location: { directory }, sessionID },
        type: "session.moved",
      });
    },
    notice,
    notices,
    notified,
    projectLatest,
    projectOrdinary: (text: string, told = true) => {
      const sessionID = Session.ID.make(S("lead"));

      const item: SessionInbox.User = {
        ...inboxEntry(sessionID),
        delivery: "steer",
        payload: { text },
        type: "user",
      };

      inbox.push(item);

      if (told) {
        bus.post({
          data: { inboxID: item.id, item, sessionID },
          type: "session.inbox.enqueued",
        });
      }

      return promote(item, told);
    },
    projectOutcome,
    promote,
    prompts,
    rejectNextPrompt: (error: Error) => {
      promptFailure = error;
    },
    requests,
    rpcs,
    scope,
    sealOf,
    ship: (
      text: string,
      session = "lead",
      delivery: CommandInvocation["delivery"] = "queue",
      files?: CommandInvocation["prompt"]["files"]
    ) =>
      run(
        present(commands.get("directorate-ship")).execute({
          delivery,
          prompt: { files, text },
          sessionID: Session.ID.make(S(session)),
        })
      ),
    /** `/directorate-ship` as an effect not yet run, so a test can interrupt its caller, as the host cancels a command. */
    shipCommand: (text: string, session = "lead") =>
      present(commands.get("directorate-ship")).execute({
        delivery: "queue",
        prompt: { text },
        sessionID: Session.ID.make(S(session)),
      }),
    skills,
    synthetics,
    tools,
  };
};

/** One activation of the plugin over the fake host. */
export type Harness = Awaited<ReturnType<typeof harness>>;

/**
 * Reloads activation `h` as OpenCode does: a new activation over the same directory, session ids, host state, and state
 * root takes its place, and the old one's scope closes. By default the old one closes first. With `overlap`, the new one
 * is built while the old one still runs, and the old scope closes after: two module activations alive at once, as an
 * overlapping location reload leaves them.
 */
export const reload = async (h: Harness, overlap = false) => {
  const { commandsLayer, deny, dir, existing, ids, run } = h.built;
  const retire = () => run(Scope.close(h.scope, Exit.void));

  const rebuild = () => harness(dir, ids, run, deny, existing, commandsLayer);

  if (!overlap) {
    await retire();

    return rebuild();
  }

  const successor = await rebuild();
  await retire();

  return successor;
};

/**
 * Two Location activations in one process, as OpenCode runs one per worktree: each has its own directory, event stream,
 * tools, and hooks, and both share the state root and the host's storage, instruction entries, inbox, and session
 * records. Their session ids differ, as real ones do.
 */
export const twoLocations = async (first: string, second: string) => ({
  first: await harness(first),
  second: await harness(second),
});
