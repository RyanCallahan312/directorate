// The fake OpenCode host the example tests run against, as one activation sees it: the shared event bus, inbox,
// doubles, registry and invokers, assembled with the holds a test sets through hooks, and the driver a test plays the
// host's side with. Host state that outlives an activation lives in a `HostWorld`, which a reload, or a second
// Location, shares. The test runner's own concerns (scopes, release at a test's end, log checks) stay with its adapter,
// `test/harness.ts`; everything here runs on whatever runner and release it is given.
import assert from "node:assert/strict";

import type { Agent, Plugin, Skill } from "@opencode/plugin/effect";
import type {
  SessionContext,
  SessionIdle as IdleEvent,
} from "@opencode/plugin/effect/session";
import { Session } from "@opencode/schema/session";
import type { SessionInbox } from "@opencode/schema/session-inbox";
import { SessionMessage } from "@opencode/schema/session-message";
import type { Tool } from "@opencode/schema/tool";
import { Data, DateTime, Deferred, Effect } from "effect";
import type { Schema, Types } from "effect";

import { openCodeVersion, stubToolContext } from "../tool-context.ts";
import {
  idleAfter,
  instructionEntries,
  sessionContext,
  sessionGet,
  seedingRecords,
  seedingSessions,
  sessionWait,
  storageDouble,
} from "./doubles.ts";
import type { Hold } from "./doubles.ts";
import { hostEventBus } from "./event-bus.ts";
import type { HoldOutcome } from "./event-bus.ts";
import { hostInbox } from "./inbox.ts";
import type { InboxItem } from "./inbox.ts";
import { decodedCall, inTurn, runCommand } from "./invokers.ts";
import { hostRegistry } from "./registry.ts";

type Context = Plugin.Context;

export type SubmittedPrompt = Parameters<Context["session"]["prompt"]>[0];

export type SyntheticPrompt = Parameters<Context["session"]["synthetic"]>[0];

export type CommandInvocation = Parameters<typeof runCommand>[2];

/** Runs one of the plugin's effects as the test runs it. */
export type Run = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;

/** Waits for `held`, returning `"released"` when let go or `"cancelled"` when teardown interrupts it. */
export type Release = <A, E, R>(
  held: Effect.Effect<A, E, R>
) => Effect.Effect<HoldOutcome, E, R>;

/** A value the test expects to be there. */
export const present = <T>(value: T | null | undefined): T => {
  assert.ok(value !== undefined && value !== null, "expected a value");

  return value;
};

export interface BusEvent {
  created?: number;
  data: object;
  type: string;
}

/**
 * The shared event bus, as the example tests drive it: events stamped with the host's clock, the next one held at a
 * test's request until it lets go or `release` lets it go, and a held event acknowledged by the following pull even if
 * its own was interrupted.
 */
export const heldEventBus = ({
  now,
  release,
  run,
}: {
  readonly now: () => number;
  readonly release: Release;
  readonly run: Run;
}) => {
  let gate:
    | { entered: Deferred.Deferred<true>; letGo: Deferred.Deferred<true> }
    | undefined;

  const bus = Effect.runSync(
    hostEventBus<BusEvent & { created: number }>({
      acknowledgeHeld: true,
      droppable: true,
      hold: Effect.suspend(() => {
        if (!gate) {
          return Effect.succeed("released" as const);
        }

        const { entered, letGo } = gate;
        gate = undefined;

        return Deferred.succeed(entered, true).pipe(
          Effect.andThen(release(Deferred.await(letGo)))
        );
      }),
    })
  );

  return {
    /** The host drops the plugin's subscription; events emitted from now on wait for the next one. */
    drop: bus.drop,
    /** Resolves once the plugin has handled the event. */
    emit: async (event: BusEvent) => {
      await run(bus.emit({ created: now(), ...event }));
    },
    holdNext: () => {
      const entered = Deferred.makeUnsafe<true>();
      const letGo = Deferred.makeUnsafe<true>();
      gate = { entered, letGo };

      return {
        entered: run(Deferred.await(entered)),
        release: () => Effect.runSync(Deferred.succeed(letGo, true)),
      };
    },
    post: (event: BusEvent) => {
      bus.post({ created: now(), ...event });
    },
    subscribe: bus.subscribe,
  };
};

/** A permission rule's denial, as the host reports it. */
export class Denied extends Data.TaggedError("Denied")<{ message: string }> {}

export type JsonPrimitive = string | number | boolean | null | undefined;

export interface ToolInput {
  [key: string]:
    | JsonPrimitive
    | ToolInput
    | readonly (JsonPrimitive | ToolInput)[];
}

export interface ToolContext extends Pick<
  typeof stubToolContext,
  "progress" | "tool"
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
  ) => Effect.Effect<{ content: string }, Tool.Error>;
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

/** The host always hands a session prompt hook the request's messages; a test may leave them out. */
const withMessages = (event: SessionHookEvent) => {
  event.messages ??= [];

  return event;
};

/** The hooks the plugin registered, as a test calls them: absent until the plugin registers one. */
export interface Hooks {
  readonly "permission.evaluate":
    | ((event: PermissionHookEvent) => Promise<PermissionHookEvent>)
    | undefined;
  readonly "session.compaction":
    | ((event: SessionHookEvent) => Promise<void>)
    | undefined;
  readonly "session.context":
    | ((event: SessionHookEvent) => Promise<void>)
    | undefined;
  readonly "session.experimental.idle":
    | ((event: IdleEvent) => Promise<void>)
    | undefined;
  readonly "session.generate":
    | ((event: SessionHookEvent) => Promise<void>)
    | undefined;
  readonly "tool.execute.after":
    | ((event: ToolAfterEvent) => Promise<void>)
    | undefined;
  readonly "tool.execute.before":
    | ((event: ToolBeforeEvent) => Promise<void>)
    | undefined;
}

type HookEvent =
  | PermissionHookEvent
  | SessionHookEvent
  | IdleEvent
  | ToolBeforeEvent
  | ToolAfterEvent;

/** A hook handler the plugin registered, as the harness calls it. */
type HookHandler = (event: HookEvent) => Effect.Effect<void>;

/** What the host records of a session beyond its agent and parent. */
export type SessionRecord = Partial<
  Pick<Session.Info, "outcome" | "revert">
> & {
  time: Partial<Session.Info["time"]>;
};

/**
 * Host state that outlives a plugin activation: what a reload hands to the activation that replaces the old one, and
 * what two Locations of one OpenCode server share.
 */
export const hostWorld = () => {
  /** Sessions the host is executing right now, whatever their recorded times say. */
  const executing = new Set<string>();

  /** Each storage key the plugin read, so a test can show what a sweep left alone. */
  const storageReads: string[] = [];

  return {
    /** Instruction entries per session. */
    entries: new Map<string, Map<string, string>>(),
    executing,
    /** Sessions whose instruction-entry writes the host refuses, while a test leaves them here. */
    failingEntries: new Set<string>(),
    /** The host's queue, and each session's history as the host projects it. */
    inbox: hostInbox({ dedupe: "held" }),
    movedSessions: new Map<string, string>(),
    /** Each child session's parent. */
    parents: new Map<string, string>(),
    /** Each session's agent, which the host records when the session is created. */
    sessionAgents: new Map<string, string>(),
    sessionRecords: new Map<string, SessionRecord>(),
    /** OpenCode persists plugin storage across reloads and shares it across Locations. */
    storage: new Map<string, Schema.Json>(),
    storageByPlugin: new Map<string, Map<string, Schema.Json>>(),
    storageReads,
    /** `session.wait` calls block on an executing session, until the caller's timeout interrupts them. */
    waits: sessionWait((sessionID) => executing.has(sessionID)),
    /**
     * Whether activations built from now on get `session.create` and `session.remove` (off by default, as in a host
     * that cannot seed sessions), and the sessions they created and removed.
     */
    seeding: { ...seedingRecords(), enabled: false },
  };
};

export type HostWorld = ReturnType<typeof hostWorld>;

export interface FakeHostOptions<Id extends string> {
  readonly world: HostWorld;
  /** Other plugin IDs share the world but see their own storage namespace. */
  readonly pluginID?: string;
  readonly directory: string;
  /** The session ID a test calls `name`. */
  readonly session: (name: string) => Id;
  /** The host's clock, which a test may have made virtual. */
  readonly now: () => number;
  readonly run: Run;
  /** Lets a hold go once the test does, or ends. */
  readonly release: <A>(held: Promise<A>) => Promise<A | true>;
  readonly releaseEffect: Release;
  /** Whether the host denies a permission request. */
  readonly deny: (request: { action: string; resources: string[] }) => boolean;
  /** An agent and a skill the host already has, as another plugin's would be. */
  readonly existing?:
    | { agent: Types.DeepMutable<Agent.Info>; skill: Skill.Info }
    | undefined;
}

/** One activation's fake host over `world`: the context the plugin is given, and the driver for the host's side. */
export const fakeHost = <Id extends string, RpcHandler>({
  deny,
  directory,
  existing,
  now,
  pluginID = "directorate",
  release,
  releaseEffect,
  run,
  session: S,
  world,
}: FakeHostOptions<Id>) => {
  const registry = hostRegistry<RegisteredTool, RpcHandler, HookHandler>({
    edits: "ignored",
  });

  const { agents, commands, rpcs, skills, tools } = registry;

  const storage =
    pluginID === "directorate"
      ? world.storage
      : (world.storageByPlugin.get(pluginID) ?? new Map<string, Schema.Json>());

  if (pluginID !== "directorate") {
    world.storageByPlugin.set(pluginID, storage);
  }

  const registerHook =
    (domain: string) => (name: string, handler: HookHandler) => {
      const callback: HookHandler = (event) => handler(event);

      return registry
        .hook(domain)(name, callback)
        .pipe(
          Effect.as({
            dispose: Effect.sync(() => {
              const key = `${domain}.${name}`;
              const handlers = registry.hookHandlers(key);

              registry.hooks.set(
                key,
                handlers.filter((entry) => entry !== callback)
              );
            }),
          })
        );
    };

  const lastHandler = (key: string) => {
    const handler = registry.hookHandlers(key).at(-1);

    return (
      handler &&
      (async (event: HookEvent) => {
        await run(handler(event));
      })
    );
  };

  /** Hooks mutate the same event, in registration order. */
  const trigger = <Event extends HookEvent>(key: string) => {
    const handlers = registry.hookHandlers(key);

    return handlers.length === 0
      ? undefined
      : async (event: Event) => {
          await inTurn(handlers, async (handler) => {
            await run(handler(event));
          });

          return event;
        };
  };

  /**
   * Every handler registered for a session prompt hook, in order, for an event with a system prompt; otherwise the last.
   */
  const chained = (key: string) => {
    const handlers = registry.hookHandlers(key);

    return handlers.length === 0
      ? undefined
      : async (event: SessionHookEvent) => {
          await inTurn(
            "system" in event ? handlers : handlers.slice(-1),
            async (handler) => {
              await run(handler(withMessages(event)));
            }
          );
        };
  };

  const triggerContext = async (event: SessionHookEvent) =>
    await present(trigger<SessionHookEvent>("session.context"))(event);

  const hooks: Hooks = {
    get "permission.evaluate"() {
      return trigger<PermissionHookEvent>("permission.evaluate");
    },
    get "session.compaction"() {
      return chained("session.compaction");
    },
    get "session.context"() {
      const handler = trigger<SessionHookEvent>("session.context");

      return (
        handler &&
        (async (event: SessionHookEvent) => {
          await handler(withMessages(event));
        })
      );
    },
    get "session.experimental.idle"() {
      return lastHandler("session.experimental.idle");
    },
    get "session.generate"() {
      return chained("session.generate");
    },
    get "tool.execute.after"() {
      return lastHandler("tool.execute.after");
    },
    get "tool.execute.before"() {
      return lastHandler("tool.execute.before");
    },
  };

  const asserted: string[] = [];
  const requests: { action: string; resources: string[] }[] = [];
  const interrupted: string[] = [];
  const notices: string[] = [];
  const notified = Deferred.makeUnsafe<string>();

  if (existing) {
    agents.set(existing.agent.id, structuredClone(existing.agent));
    skills.set(existing.skill.id, structuredClone(existing.skill));
  }

  const prompts: SubmittedPrompt[] = [];
  const synthetics: SyntheticPrompt[] = [];
  const checkpoints = new Map<string, SessionMessage.CompactionCompleted>();
  const deleted = new Set<string>();
  const bus = heldEventBus({ now, release: releaseEffect, run });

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
    Effect.promise(
      async () => await release(duringAdmission?.(input) ?? Promise.resolve())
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

  /** What the test holds `operation` on, if it asked to: neither a history read nor a storage removal is ever held. */
  const waitForHold = (pending: Promise<void> | undefined) =>
    pending ? Effect.promise(async () => await release(pending)) : Effect.void;

  const hold: Hold = (operation) =>
    Effect.suspend(() => {
      switch (operation.kind) {
        case "sessionGet": {
          return waitForHold(beforeGet?.(operation.sessionID));
        }

        case "instructionRead": {
          return waitForHold(beforeEntries?.(operation.sessionID));
        }

        case "storageRead": {
          return waitForHold(beforeStorageGet?.(operation.key));
        }

        case "storageWrite": {
          return waitForHold(beforeSet?.(operation.key, operation.value));
        }

        case "sessionHistory":
        case "storageRemove": {
          return Effect.void;
        }

        default: {
          return Effect.sync(() => assert.fail("unknown hold operation"));
        }
      }
    });

  const enqueue = (input: InboxItem) => {
    const { fresh, item } = world.inbox.admit(input);

    if (fresh) {
      bus.post({
        data: { inboxID: item.id, item, sessionID: item.sessionID },
        type: "session.inbox.enqueued",
      });
    }

    return item;
  };

  const worldFields = world.seeding.enabled
    ? seedingSessions(world.seeding, "ses_seeded", (created) =>
        Effect.sync(() => {
          if (created.parentID !== undefined) {
            world.parents.set(created.id, created.parentID);
          }

          if (created.agent !== undefined) {
            world.sessionAgents.set(created.id, created.agent);
          }
        })
      )
    : {};

  const ctx = {
    agent: registry.agent,
    app: { version: openCodeVersion },
    command: registry.command,
    event: { subscribe: bus.subscribe },
    location: { directory },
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
      hook: registerHook("permission"),
    },
    rpc: registry.rpc,
    session: {
      ...worldFields,
      context: sessionContext(hold, (sessionID) => {
        const messages = world.inbox.messages(sessionID);
        const checkpoint = checkpoints.get(sessionID);

        return checkpoint ? [checkpoint, ...messages] : messages;
      }),
      get: sessionGet(hold, (sessionID) =>
        deleted.has(sessionID)
          ? undefined
          : {
              agent: world.sessionAgents.get(sessionID),
              id: sessionID,
              location: {
                directory: world.movedSessions.get(sessionID) ?? directory,
              },
              parentID: world.parents.get(sessionID),
              time: {},
              ...world.sessionRecords.get(sessionID),
            }
      ),
      hook: registerHook("session"),
      instructions: {
        entry: instructionEntries(world.entries, hold, {
          refuse: (sessionID, key) =>
            world.failingEntries.has(sessionID)
              ? new Denied({
                  message: `the host refused ${key} for ${sessionID}`,
                })
              : undefined,
        }),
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

          if (!world.inbox.has(id)) {
            synthetics.push(input);
            notices.push(text);
          }

          return enqueue(item);
        }).pipe(
          Effect.tap(() => admitting(input)),
          Effect.tap(() => Deferred.succeed(notified, input.text))
        ),
      wait: (input: { sessionID: string }) =>
        Effect.suspend(() => {
          finishOnWait.get(input.sessionID)?.();
          finishOnWait.delete(input.sessionID);

          return world.waits.wait(input);
        }),
    },
    skill: registry.skill,
    storage: storageDouble(storage, hold, {
      read: (key) => {
        world.storageReads.push(key);
      },
      scan: "sorted",
    }),
    tool: { hook: registerHook("tool"), transform: registry.tool.transform },
  };

  const call = async (
    name: string,
    input: ToolInput,
    agent = "directorate_liaison",
    session = "lead",
    runTool = run
  ) => {
    const tool = present(tools.get(name));

    return await runTool(
      decodedCall(tool, input, {
        agent,
        id: "c",
        messageID: "m",
        sessionID: S(session),
        ...stubToolContext,
      })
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

    world.sessionAgents.set(sessionID, agent);

    if (parentID !== undefined) {
      world.parents.set(sessionID, parentID);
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

    return async () => {
      await present(hooks["tool.execute.after"])({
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
      deliver: async () => {
        await bus.emit({ data, type: "session.inbox.delivered" });
      },
      enqueue: async () => {
        await bus.emit({
          data: {
            ...data,
            item: { payload: { text: event.input?.prompt }, type: "user" },
          },
          type: "session.inbox.enqueued",
        });
      },
      projectDelivery: () => {
        world.inbox.project({
          ...inboxEntry(Session.ID.make(sessionID), data.inboxID),
          delivery: "queue",
          payload: { text: present(event.input?.prompt) },
          type: "user",
        });
      },
      returned: async () => {
        await present(hooks["tool.execute.after"])({
          id,
          result: { metadata: { sessionID, status: "running" } },
          sessionID: S("lead"),
          status: "completed",
          tool: "subagent",
        });
      },
    };
  };

  const idle = async (
    session = "lead",
    background: IdleEvent["background"] = []
  ) => {
    await present(hooks["session.experimental.idle"])({
      background,
      sessionID: Session.ID.make(S(session)),
    });
  };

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
    const previous = world.sessionRecords.get(sessionID);

    if (outcome === "started") {
      world.executing.add(sessionID);
      world.sessionRecords.set(sessionID, {
        ...previous,
        time: { ...previous?.time, busy: at },
      });
    } else {
      const last = previous?.time.idle;

      const ended = DateTime.makeUnsafe(
        idleAfter(
          last && DateTime.toEpochMillis(last),
          DateTime.toEpochMillis(at)
        )
      );

      world.executing.delete(sessionID);
      world.sessionRecords.set(sessionID, {
        ...previous,
        outcome,
        time: { ...previous?.time, idle: ended },
      });
      world.inbox.append(
        sessionID,
        SessionMessage.Idle.make({
          id: SessionMessage.ID.create(),
          outcome,
          time: { created: at },
          type: "idle",
        })
      );
    }

    return DateTime.toEpochMillis(at);
  };

  const execution = async (
    outcome: "started" | "succeeded",
    session = "lead"
  ) => {
    await bus.emit({
      created: projectOutcome(outcome, session),
      data: { sessionID: S(session) },
      type: `session.execution.${outcome}`,
    });
  };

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
  const promote = async (item: InboxItem, told = true) => {
    world.inbox.project(item);

    if (told) {
      await bus.emit({
        data: { inboxID: item.id, sessionID: item.sessionID },
        type: "session.inbox.delivered",
      });
    }
  };

  const projectLatest = (session = "lead", told = true) => {
    const sessionID: string = S(session);

    const item = present(
      world.inbox.items.findLast((entry) => entry.sessionID === sessionID)
    );

    return { delivery: promote(item, told), id: item.id };
  };

  const cancelInput = (sessionID: string, inboxID: string) => {
    if (world.inbox.cancel(sessionID, inboxID)) {
      bus.post({
        data: { inboxID, sessionID },
        type: "session.inbox.cancelled",
      });
    }
  };

  const promoteNext = (sessionID: string, told = true) => {
    const item = world.inbox.dequeue(sessionID);

    return item ? { delivery: promote(item, told), id: item.id } : undefined;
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

    world.inbox.put(item);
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
    bus,
    call,
    commands,
    compactHistory: (sessionID: string, summary: string) => {
      world.inbox.history.delete(sessionID);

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
      finishOnWait.set(S(session), () => {
        projectOutcome("succeeded", session);
      });
    },
    /** The host as the plugin is given it. */
    context: ctx,
    createSession,
    deleteSession: async (session: string) => {
      const sessionID = S(session);
      deleted.add(sessionID);

      await bus.emit({ data: { sessionID }, type: "session.deleted" });
    },
    deliver: async (session = "lead") => {
      const sessionID = S(session);
      const { delivery, id } = present(promoteNext(sessionID));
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
    move: async (destination: string) => {
      const sessionID = S("lead");
      world.movedSessions.set(sessionID, destination);

      await bus.emit({
        data: { location: { directory: destination }, sessionID },
        type: "session.moved",
      });
    },
    notice,
    notices,
    notified,
    projectLatest,
    projectOrdinary: async (text: string, told = true) => {
      const sessionID = Session.ID.make(S("lead"));

      const item: SessionInbox.User = {
        ...inboxEntry(sessionID),
        delivery: "steer",
        payload: { text },
        type: "user",
      };

      world.inbox.put(item);

      if (told) {
        bus.post({
          data: { inboxID: item.id, item, sessionID },
          type: "session.inbox.enqueued",
        });
      }

      await promote(item, told);
    },
    projectOutcome,
    promote,
    prompts,
    rejectNextPrompt: (error: Error) => {
      promptFailure = error;
    },
    requests,
    rpcs,
    ship: async (
      text: string,
      session = "lead",
      delivery: CommandInvocation["delivery"] = "queue",
      files?: CommandInvocation["prompt"]["files"]
    ) => {
      await run(
        runCommand(commands, "directorate-ship", {
          delivery,
          prompt: { files, text },
          sessionID: Session.ID.make(S(session)),
        })
      );
    },
    /** `/directorate-ship` as an effect not yet run, so a test can interrupt its caller, as the host cancels a command. */
    shipCommand: (text: string, session = "lead") =>
      runCommand(commands, "directorate-ship", {
        delivery: "queue",
        prompt: { text },
        sessionID: Session.ID.make(S(session)),
      }),
    skills,
    synthetics,
    tools,
    triggerContext,
    cancelInput,
    promoteNext,
  };
};

/** One activation's fake host. */
export type FakeHost = ReturnType<typeof fakeHost>;
