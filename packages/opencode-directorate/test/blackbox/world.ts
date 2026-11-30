import { Agent } from "@opencode/plugin/effect";
import type { Plugin, Rpc, Skill, Tool } from "@opencode/plugin/effect";
import type { CommandDefinition } from "@opencode/plugin/effect/command";
import { Event } from "@opencode/schema/event";
import type { SessionInbox } from "@opencode/schema/session-inbox";
import { SessionMessage } from "@opencode/schema/session-message";
import {
  Data,
  DateTime,
  Effect,
  Predicate,
  Queue,
  Schema,
  Stream,
} from "effect";
import type { Types } from "effect";

import { generatedMessage } from "./recording.ts";
import type { Causal, FilingNotice, Recording, Roots } from "./recording.ts";

type Context = Plugin.Context;

type Prompt = Parameters<Context["session"]["prompt"]>[0];

type Synthetic = Parameters<Context["session"]["synthetic"]>[0];

// Ship forwards this prompt through its actor mailbox; fiber context need not follow it.
export const promptAttempt = Symbol("oracle.promptAttempt");

type Item = SessionInbox.User | SessionInbox.Synthetic;

type Idle = SessionMessage.Idle;

export interface HookPayload {
  readonly sessionID: string;
}

type Hook = (input: HookPayload) => Effect.Effect<void, unknown>;

export const rpcError = (
  type: string,
  message: string,
  data?: Schema.Json
) => ({
  data,
  message,
  type,
});

type RpcMethod = (
  input: Schema.Json | undefined,
  context: { error: typeof rpcError }
) => Effect.Effect<unknown, unknown>;

export type Outcome = "succeeded" | "failed" | "interrupted";

export interface HostEvent {
  readonly type: string;
  readonly data: unknown;
  readonly created?: number;
  readonly id?: Event.ID;
}

interface RecordState {
  agent: string;
  parentID?: string;
  busy?: number;
  idle?: number;
  outcome?: Outcome;
  deleted?: boolean;
}

export const field = <A>(data: A, key: string) =>
  Predicate.hasProperty(data, key) ? data[key] : undefined;

const inboxId = (value: Schema.Json | undefined) =>
  field(field(value, "inbox"), "id");

const shipSession = (key: string) => key.replace(/^ship(?:-attach)?:/u, "");

const shipLane = (key: string) =>
  key.startsWith("ship-attach:") ? `ship:${shipSession(key)}` : key;

const correlation = (session: string, id: string) => `inbox:${session}:${id}`;

const shipIdentity = Schema.is(
  Schema.Struct({
    boot: Schema.String.check(Schema.isUUID()),
    id: Schema.String.check(Schema.isUUID()),
    startedAt: Schema.Finite,
  })
);

const isSubmissionIntent = (value: Schema.Json | undefined) => {
  if (!shipIdentity(value)) {
    return false;
  }

  const continuation = field(field(value, "inbox"), "continuation");

  if (continuation === true) {
    return (
      field(value, "admitting") === true && field(value, "status") === "waiting"
    );
  }

  return (
    continuation === false &&
    field(value, "status") === "paused" &&
    field(value, "reason") === "Could not send the ship prompt."
  );
};

class Refused extends Data.TaggedError("Refused")<{ message: string }> {}

const SessionNotFound = Schema.TaggedStruct("Session.NotFoundError", {
  sessionID: Schema.String,
});

const register = <A>(transform: (editor: A) => void, editor: A) =>
  Effect.sync(() => {
    transform(editor);

    return { dispose: Effect.void };
  });

export const gate = (skip: number) => ({
  entered: Promise.withResolvers<true>(),
  release: Promise.withResolvers<true>(),
  skip,
});

export type Gate = ReturnType<typeof gate>;

export const worldFor = (roots: Roots, trace: Recording, now: () => number) => {
  const storage = new Map<string, Schema.Json>();
  const sessions = new Map<string, RecordState>();
  const instructions = new Map<string, Map<string, string>>();
  const inbox = new Map<string, Item>();
  const queued = new Set<string>();
  const history = new Map<string, (Item | Idle)[]>();
  const gates = new Map<string, Gate>();
  const promptCounts = new Map<string, number>();
  const faults = new Map<string, string>();
  const crashed = new Set<string>();
  const ack = new Set<string>();
  let idCounter = 0;
  let eventCounter = 0;
  const time = () => ({ created: DateTime.makeUnsafe(now()) });
  const hostId = () => SessionMessage.ID.make(`msg_host_${(idCounter += 1)}`);

  // A second script must not be suppressed by the process-wide event ring.
  const eventId = () =>
    Event.ID.make(`evt_(${roots.home})/${(eventCounter += 1)}`);

  const list = (sessionID: string) => history.get(sessionID) ?? [];

  const project = (sessionID: string, item: Item | Idle) => {
    history.set(sessionID, [...list(sessionID), item]);
  };

  const hold = (point: string) =>
    Effect.suspend(() => {
      const first = gates.get(point);

      if (!first) {
        return Effect.void;
      }

      if (first.skip > 0) {
        first.skip -= 1;

        return Effect.void;
      }

      return Effect.sync(() => first.entered.resolve(true)).pipe(
        Effect.andThen(Effect.promise(() => first.release.promise))
      );
    });

  const takeFault = (session: string, name: string) => {
    if (faults.get(session) !== name) {
      return false;
    }

    faults.delete(session);

    return true;
  };

  const change = (
    kind: string,
    key: string,
    value?: Schema.Json,
    previous?: Schema.Json,
    causal?: readonly Causal[]
  ) =>
    trace.observe(
      kind,
      shipLane(key),
      { key, previous, value },
      causal?.length ? { causal } : undefined
    );

  const activate = Effect.gen(function* activate() {
    const bootStep = trace.step();

    const queue = yield* Queue.unbounded<{
      event: HostEvent;
      ack: () => void;
    }>();

    const pull = Promise.withResolvers<true>();
    const stopped = Promise.withResolvers<true>();
    const hooks = new Map<string, Hook[]>();
    const commands = new Map<string, CommandDefinition>();
    const tools = new Map<string, Tool.Info>();
    const rpcs = new Map<string, { method: RpcMethod; schema: Rpc.Method }>();
    const agents = new Map<string, Types.DeepMutable<Agent.Info>>();
    const skills = new Map<string, Skill.Info>();
    let acknowledge: (() => void) | undefined;
    let pending = 0;

    const emit = (event: HostEvent, wait: boolean) =>
      Effect.gen(function* publish() {
        const handed = Promise.withResolvers<true>();
        const id = event.id ?? eventId();
        const stamped = { created: now(), ...event, id };
        trace.observe(
          "host.event",
          String(field(event.data, "sessionID") ?? "location"),
          stamped
        );
        pending += 1;
        yield* Queue.offer(queue, {
          ack: () => {
            pending -= 1;
            handed.resolve(true);
          },
          event: stamped,
        });

        if (wait) {
          yield* Effect.promise(() =>
            Promise.race([handed.promise, stopped.promise])
          );
        }
      });

    const hook = (domain: string) => (name: string, handle: Hook) =>
      Effect.sync(() => {
        const key = `${domain}.${name}`;
        hooks.set(key, [...(hooks.get(key) ?? []), handle]);

        return { dispose: Effect.void };
      });

    const reportRoute = (input: Prompt | Synthetic, ship: boolean) => {
      const seal =
        /\b(?:the directive for|recovered review)\s+(?<id>directorate-\d{14}-[\da-f]{6})\b/u.exec(
          input.text
        )?.groups?.id;

      const filing = seal === undefined ? undefined : trace.filings.get(seal);

      if (filing) {
        return { filing, lane: `review:${filing.seal}` };
      }

      return { lane: `${ship ? "ship" : "session"}:${input.sessionID}` };
    };

    const beforeEnqueue = (sessionID: string, lane: string, id: string) =>
      Effect.suspend(() => {
        if (takeFault(sessionID, "refuse")) {
          const error = new Refused({
            message: "scripted refusal before enqueue",
          });

          trace.observe("inbox.error", lane, { error, id });

          return Effect.fail(error);
        }

        if (takeFault(sessionID, "lost")) {
          const error = new Error("scripted admission lost before enqueue");

          trace.observe("inbox.error", lane, { error, id });

          return Effect.die(error);
        }

        return Effect.void;
      });

    const afterEnqueue = (sessionID: string, lane: string, id: string) =>
      Effect.suspend(() => {
        if (takeFault(sessionID, "uncertain")) {
          const error = new Error("scripted admission lost after enqueue");

          trace.observe("inbox.error", lane, { error, id });

          return Effect.die(error);
        }

        if (takeFault(sessionID, "ack")) {
          ack.add(sessionID);
        }

        if (takeFault(sessionID, "crash")) {
          crashed.add(sessionID);
        }

        return Effect.void;
      });

    const admitted = (
      type: "prompt" | "synthetic",
      input: (Prompt | Synthetic) & {
        readonly [promptAttempt]?: (key: string) => void;
      }
    ) =>
      Effect.gen(function* admit() {
        const { sessionID, text } = input;
        const id = input.id ?? hostId();
        const before = storage.get(`ship:${sessionID}`);
        const ship = input.metadata?.source === "directorate-ship";
        const { filing, lane } = reportRoute(input, ship);

        const key = correlation(sessionID, id);

        const filingEvent = (phase: FilingNotice["phase"]) =>
          filing ? { filing: { ...filing, id, phase } } : undefined;

        if (ship && type === "prompt") {
          input[promptAttempt]?.(key);
        }

        trace.observe(
          "inbox.attempt",
          lane,
          { method: type, ...input, id, visibleShip: before },
          ship
            ? { causal: [{ key, phase: "attempt" }] }
            : filingEvent("attempt")
        );

        if (ship) {
          yield* beforeEnqueue(sessionID, lane, id);
        }

        const existing = inbox.get(id);

        const item: Item =
          existing ??
          (type === "prompt"
            ? {
                delivery: input.delivery ?? "queue",
                id,
                payload: { metadata: input.metadata, text },
                sessionID,
                time: time(),
                type: "user",
              }
            : {
                delivery: input.delivery ?? "steer",
                id,
                payload: {
                  description:
                    "description" in input ? input.description : undefined,
                  metadata: input.metadata,
                  text,
                },
                sessionID,
                time: time(),
                type: "synthetic",
              });

        if (!existing) {
          inbox.set(id, item);
          queued.add(id);
          trace.observe("inbox.admit", lane, item, filingEvent("admitted"));
          yield* emit(
            {
              data: { inboxID: id, item, sessionID },
              type: "session.inbox.enqueued",
            },
            false
          );
        }

        yield* hold(`admission:${sessionID}`);

        if (ship) {
          yield* afterEnqueue(sessionID, lane, id);
        }

        trace.observe("inbox.return", lane, {
          deduped: existing !== undefined,
          id,
          item,
        });

        return item;
      });

    const ctx = {
      agent: {
        transform: (transform: Parameters<Context["agent"]["transform"]>[0]) =>
          register(transform, {
            default: (id) =>
              trace.observe("host.defaultAgent", "registration", id),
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
          }),
      },
      app: { version: "2.4.2" },
      command: {
        transform: (
          transform: Parameters<Context["command"]["transform"]>[0]
        ) =>
          register(transform, {
            add: (definition) => {
              commands.set(definition.name, definition);
            },
          }),
      },
      event: {
        subscribe: ({ types }: { types?: readonly string[] } = {}) =>
          Stream.fromEffectRepeat(
            Effect.gen(function* nextEvent() {
              pull.resolve(true);
              const previous = acknowledge;
              acknowledge = undefined;
              previous?.();
              const next = yield* Queue.take(queue);
              yield* hold("event");
              acknowledge = next.ack;

              return next.event;
            })
          ).pipe(
            Stream.filter((event) => !types || types.includes(event.type))
          ),
      },
      location: { directory: roots.repo },
      model: { list: () => Effect.succeed({ data: [] }) },
      options: {},
      permission: {
        assert: (input: Parameters<Context["permission"]["assert"]>[0]) =>
          hold(`permissionAssert:${input.sessionID}`).pipe(
            Effect.andThen(
              Effect.sync(() => {
                trace.observe("permission.assert", input.sessionID, input);
              })
            ),
            Effect.andThen(hold(`permissionAsserted:${input.sessionID}`))
          ),
        hook: hook("permission"),
      },
      rpc: {
        register: (
          definition: Rpc.Definition,
          handlers: Record<string, RpcMethod>
        ) =>
          Effect.sync(() => {
            for (const [method, schema] of Object.entries(definition.methods)) {
              const handle = handlers[method];

              if (handle) {
                rpcs.set(`${definition.id}.${method}`, {
                  method: handle,
                  schema,
                });
              }
            }

            return {
              dispose: Effect.void,
              events: {
                emit: (...args: unknown[]) =>
                  Effect.sync(() => {
                    trace.observe("rpc.event", definition.id, args);
                  }),
              },
            };
          }),
      },
      session: {
        context: ({ sessionID }: { sessionID: string }) =>
          hold(`sessionHistory:${sessionID}`).pipe(
            Effect.andThen(
              Effect.sync(() => {
                const messages = list(sessionID).map((entry) =>
                  entry.type === "idle"
                    ? entry
                    : {
                        ...entry.payload,
                        id: entry.id,
                        time: entry.time,
                        type: entry.type,
                      }
                );

                trace.observe("history.read", sessionID, messages);

                return messages;
              })
            )
          ),
        get: ({ sessionID }: { sessionID: string }) =>
          hold(`sessionGet:${sessionID}`).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                const record = sessions.get(sessionID);
                trace.observe("session.read", sessionID, record);

                if (!record || record.deleted) {
                  return Effect.fail(SessionNotFound.make({ sessionID }));
                }

                return Effect.succeed({
                  agent: record.agent,
                  id: sessionID,
                  location: { directory: roots.repo },
                  outcome: record.outcome,
                  parentID: record.parentID,
                  time: {
                    busy:
                      record.busy === undefined
                        ? undefined
                        : DateTime.makeUnsafe(record.busy),
                    idle:
                      record.idle === undefined
                        ? undefined
                        : DateTime.makeUnsafe(record.idle),
                  },
                });
              })
            )
          ),
        hook: hook("session"),
        instructions: {
          entry: {
            list: ({ sessionID }: { sessionID: string }) =>
              hold(`instructionRead:${sessionID}`).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    const entries = [
                      ...(instructions.get(sessionID) ?? []),
                    ].map(([key, value]) => ({ key, value }));

                    trace.observe("instructions.read", sessionID, entries);

                    return entries;
                  })
                )
              ),
            put: ({
              sessionID,
              key,
              value,
            }: {
              sessionID: string;
              key: string;
              value: string;
            }) =>
              Effect.sync(() => {
                const entries =
                  instructions.get(sessionID) ?? new Map<string, string>();

                instructions.set(sessionID, entries);
                entries.set(key, value);
                trace.observe("instructions.write", sessionID, { key, value });
              }),
            remove: ({ sessionID, key }: { sessionID: string; key: string }) =>
              Effect.sync(() => {
                instructions.get(sessionID)?.delete(key);
                trace.observe("instructions.remove", sessionID, { key });
              }),
          },
        },
        interrupt: ({ sessionID }: { sessionID: string }) =>
          Effect.sync(() => {
            trace.observe("session.interrupt", sessionID, { sessionID });
          }),
        prompt: (input: Prompt) => admitted("prompt", input),
        synthetic: (input: Synthetic) => admitted("synthetic", input),
        wait: ({ sessionID }: { sessionID: string }) =>
          Effect.suspend(() => {
            const record = sessions.get(sessionID);
            trace.observe("session.wait", sessionID, record);

            return record?.busy !== undefined &&
              (record.idle === undefined || record.idle < record.busy)
              ? Effect.never
              : Effect.void;
          }),
      },
      skill: {
        transform: (transform: Parameters<Context["skill"]["transform"]>[0]) =>
          register(transform, {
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
          }),
      },
      storage: {
        get: (key: string) =>
          hold(`storageRead:${key}`).pipe(
            Effect.andThen(
              Effect.sync(() => {
                const value = structuredClone(storage.get(key));
                change("storage.read", key, value);

                return value;
              })
            )
          ),
        remove: (key: string) =>
          hold(`storageWrite:${key}`).pipe(
            Effect.andThen(
              Effect.sync(() => {
                const before = storage.get(key);
                storage.delete(key);
                change("storage.remove", key, undefined, before);
              })
            )
          ),
        scan: ({
          prefix,
          after,
          limit,
        }: {
          prefix: string;
          after?: string;
          limit?: number;
        }) =>
          Effect.sync(() => {
            const matches = [...storage.keys()]
              .toSorted()
              .filter(
                (key) =>
                  key.startsWith(prefix) && (after === undefined || key > after)
              );

            const entries = matches.slice(0, limit).map((key) => ({
              key,
              value: structuredClone(storage.get(key)),
            }));

            const next =
              entries.length < matches.length ? entries.at(-1)?.key : undefined;

            trace.observe(
              "storage.scan",
              prefix,
              { after, entries, next },
              undefined,
              bootStep
            );

            return { entries, next };
          }),
        set: (key: string, value: Schema.Json) =>
          hold(`storageWrite:${key}`).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                const before = storage.get(key);
                const session = shipSession(key);
                const id = inboxId(value);
                const intent = Predicate.isString(id) && !inbox.has(id);

                // The intent can fail before admission exposes the generated ID.
                if (
                  key.startsWith("ship:") &&
                  generatedMessage(id) &&
                  isSubmissionIntent(value) &&
                  !(isSubmissionIntent(before) && inboxId(before) === id)
                ) {
                  const count = promptCounts.get(session) ?? 0;
                  promptCounts.set(session, count + 1);
                  trace.fresh("ship-message", id, `prompt:${session}:${count}`);
                }

                const commit =
                  Predicate.isString(id) &&
                  inbox.has(id) &&
                  field(value, "status") === "waiting";

                if (
                  key.startsWith("ship:") &&
                  ((intent && takeFault(session, "intent")) ||
                    ack.delete(session) ||
                    crashed.has(session))
                ) {
                  const error = new Error("scripted storage write failure");
                  trace.observe("storage.error", key, { error, key, value });

                  return Effect.die(error);
                }

                storage.set(key, structuredClone(value));
                let phase: Causal["phase"] | undefined;

                if (intent) {
                  phase = "intent";
                } else if (commit) {
                  phase = "commit";
                }

                const causal: readonly Causal[] | undefined =
                  phase && Predicate.isString(id)
                    ? [{ key: correlation(session, id), phase }]
                    : undefined;

                change("storage.write", key, value, before, causal);

                return Effect.void;
              })
            )
          ),
      },
      tool: {
        hook: hook("tool"),
        transform: (transform: Parameters<Context["tool"]["transform"]>[0]) =>
          register(transform, {
            add: (tool) => {
              tools.set(tool.name, tool);
            },
            get: (id) => {
              const tool = tools.get(id);

              return tool ? { ...tool, id } : undefined;
            },
            list: () => [...tools].map(([id, tool]) => ({ ...tool, id })),
            namespace: () => {
              throw new Error(
                "Blackbox host does not implement tool namespaces"
              );
            },
            remove: (id) => {
              tools.delete(id);
            },
            update: () => {
              throw new Error("Blackbox host does not implement tool edits");
            },
          }),
      },
    };

    // SAFETY: the controlled host implements the domains exercised by the driver; an unknown domain is a hard test failure.
    const context = new Proxy(
      Object.assign(Object.create(null) as Context, ctx),
      {
        get: (target, key) => {
          if (!Reflect.has(target, key)) {
            throw new Error(`Unsupported blackbox host domain: ${String(key)}`);
          }

          return field(target, String(key));
        },
      }
    );

    return {
      commands,
      context,
      emit,
      hooks,
      pending: () => pending !== 0,
      pull,
      rpcs,
      stopped,
      tools,
    };
  });

  return {
    ack,
    activate,
    crashed,
    eventId,
    faults,
    gates,
    history,
    hostId,
    inbox,
    instructions,
    project,
    queued,
    sessions,
    storage,
    time,
  };
};
