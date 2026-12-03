import { Agent } from "@opencode/plugin/effect";
import type { Rpc, Skill } from "@opencode/plugin/effect";
import type { CommandDefinition } from "@opencode/plugin/effect/command";
import { Effect } from "effect";
import type { Types } from "effect";

/** What the host answers a registration with: nothing this host disposes of. */
const registered = { dispose: Effect.void };

const transform =
  <Editor>(editor: Editor) =>
  (apply: (editor: Editor) => void) =>
    Effect.sync(() => {
      apply(editor);

      return registered;
    });

export interface RegistryOptions<RegisteredTool, RpcHandler> {
  /**
   * Whether the plugin's removals and edits of agents, skills and tools take effect (the black-box world) or are ignored
   * (the harness).
   */
  readonly edits: "applied" | "ignored";
  /** Observes the plugin naming the default agent. */
  readonly defaultAgent?: (id: string) => void;
  /** Observes each hook the plugin registers, as `<domain>.<name>`, in the order it registers them. */
  readonly hooked?: (key: string) => void;
  /** Observes an event the plugin's RPC server emits. */
  readonly rpcEvent?: (id: string, args: unknown[]) => void;
  /**
   * Observes each registration the plugin hands the host, in order, before the registry files it by name: a second
   * registration under one name replaces the first in the registry, but is still observed.
   */
  readonly added?: {
    readonly command?: (definition: CommandDefinition) => void;
    readonly rpc?: (
      definition: Rpc.Definition,
      handlers: Record<string, RpcHandler>
    ) => void;
    readonly skill?: (skill: Skill.Info) => void;
    readonly tool?: (tool: RegisteredTool) => void;
  };
}

/**
 * What the plugin registers with one activation's host: its agents, skills, commands, tools, RPC handlers and hooks,
 * and the editors it registers them through. A host views tools, RPC handlers and hook handlers through its own types.
 */
export const hostRegistry = <
  RegisteredTool extends { readonly name: string },
  RpcHandler,
  HookHandler,
>({
  added,
  defaultAgent,
  edits,
  hooked,
  rpcEvent,
}: RegistryOptions<RegisteredTool, RpcHandler>) => {
  const agents = new Map<string, Types.DeepMutable<Agent.Info>>();
  const skills = new Map<string, Skill.Info>();
  const commands = new Map<string, CommandDefinition>();
  const tools = new Map<string, RegisteredTool>();
  const hooks = new Map<string, HookHandler[]>();

  const rpcs = new Map<
    string,
    { definition: Rpc.Definition; handlers: Record<string, RpcHandler> }
  >();

  const applied = edits === "applied";

  return {
    agent: {
      transform: transform({
        default: (id: string) => {
          defaultAgent?.(id);
        },
        get: (id: string) => agents.get(id),
        list: () => [...agents.values()],
        remove: (id: string) => {
          if (applied) {
            agents.delete(id);
          }
        },
        update: (
          id: string,
          update: (agent: Types.DeepMutable<Agent.Info>) => void
        ) => {
          const agent = agents.get(id) ?? Agent.Info.default(Agent.ID.make(id));

          update(agent);
          agents.set(id, agent);
        },
      }),
    },
    agents,
    command: {
      transform: transform({
        add: (definition: CommandDefinition) => {
          added?.command?.(definition);
          commands.set(definition.name, definition);
        },
      }),
    },
    commands,
    /** Registers a handler for `<domain>.<name>`, after any registered before it. */
    hook: (domain: string) => (name: string, handler: HookHandler) =>
      Effect.sync(() => {
        const key = `${domain}.${name}`;
        hooks.set(key, [...(hooks.get(key) ?? []), handler]);
        hooked?.(key);

        return registered;
      }),
    /** The handlers registered for a hook, in the order they were registered. */
    hookHandlers: (key: string): readonly HookHandler[] => hooks.get(key) ?? [],
    hooks,
    rpc: {
      register: (
        definition: Rpc.Definition,
        handlers: Record<string, RpcHandler>
      ) =>
        Effect.sync(() => {
          added?.rpc?.(definition, handlers);
          rpcs.set(definition.id, { definition, handlers });

          return {
            ...registered,
            events: {
              emit: (...args: unknown[]) =>
                Effect.sync(() => {
                  rpcEvent?.(definition.id, args);
                }),
            },
          };
        }),
    },
    /** A registered RPC method by `<id>.<method>`: its handler and its definition's schema. */
    rpcMethod: (name: string) => {
      for (const { definition, handlers } of rpcs.values()) {
        for (const [method, schema] of Object.entries(definition.methods)) {
          const handle = handlers[method];

          if (`${definition.id}.${method}` === name && handle !== undefined) {
            return { method: handle, schema };
          }
        }
      }
    },
    rpcs,
    skill: {
      transform: transform({
        add: (skill: Skill.Info) => {
          added?.skill?.(skill);
          skills.set(skill.id, skill);
        },
        get: (id: string) => skills.get(id),
        list: () => [...skills.values()],
        remove: (id: string) => {
          if (applied) {
            skills.delete(id);
          }
        },
        update: (id: string, update: (skill: Skill.Info) => void) => {
          const skill = skills.get(id);

          if (applied && skill) {
            update(skill);
          }
        },
      }),
    },
    skills,
    tool: {
      transform: transform({
        add: (tool: RegisteredTool) => {
          added?.tool?.(tool);
          tools.set(tool.name, tool);
        },
        get: (id: string) => {
          const tool = tools.get(id);

          return tool ? { ...tool, id } : undefined;
        },
        list: () => [...tools].map(([id, tool]) => ({ ...tool, id })),
        namespace: () => {
          throw new Error("Blackbox host does not implement tool namespaces");
        },
        remove: (id: string) => {
          if (applied) {
            tools.delete(id);
          }
        },
        update: () => {
          throw new Error("Blackbox host does not implement tool edits");
        },
      }),
    },
    tools,
  };
};
