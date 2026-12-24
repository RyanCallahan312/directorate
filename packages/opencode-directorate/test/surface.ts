// Record registrations before the fake host files them by name, so a duplicate remains visible. Agent transforms
// are edits, so capture the resulting agent definitions instead. surface.test.ts decides which order matters;
// event subscriptions start in forked fibers, independently of hook installation.
import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { Rpc, Skill } from "@opencode/plugin/effect";
import type { CommandDefinition } from "@opencode/plugin/effect/command";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  ConfigProvider,
  Effect,
  Exit,
  Latch,
  Schema,
  Scope,
  Stream,
} from "effect";

import { hostRegistry } from "./blackbox/registry.ts";
import { isolatedEnv } from "./env.ts";
import { runPromise } from "./memory-log.ts";
import * as Scratch from "./scratch.ts";
import { openCodeVersion } from "./tool-context.ts";

const { default: plugin } = await import("../src/index.ts");

type HostContext = Parameters<typeof plugin.effect>[0];

const packageRoot = path.resolve(import.meta.dirname, "..");

const sha256 = (text: string) =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** Long model-facing text, as its hash and length: a change shows up without the fixture holding every prompt. */
const digest = (text: string) => ({
  length: text.length,
  sha256: sha256(text),
});

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const decodeJsonObject = Schema.decodeUnknownSync(Schema.JsonObject);

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodeSkill = Schema.decodeUnknownSync(
  Schema.Struct({
    autoinvoke: Schema.optionalKey(Schema.Boolean),
    content: Schema.String,
    description: Schema.String,
    id: Schema.String,
    name: Schema.String,
    path: Schema.String,
  })
);

interface RegisteredTool {
  description: string;
  input: Schema.Codec<unknown, unknown>;
  name: string;
  options?: Schema.Json;
}

/** Loads the plugin against a host that only records what it is handed. */
const captureRegistrationsAt = async (state: string) => {
  const hooks: string[] = [];
  const subscriptions: Schema.Json[] = [];
  const subscribed = Latch.makeUnsafe();

  const commands: CommandDefinition[] = [];
  const rpcs: { definition: Rpc.Definition; handlers: object }[] = [];
  const skills: Skill.Info[] = [];
  const tools: RegisteredTool[] = [];

  const registry = hostRegistry<RegisteredTool, unknown, unknown>({
    added: {
      command: (definition) => {
        commands.push(definition);
      },
      rpc: (definition, handlers) => {
        rpcs.push({ definition, handlers });
      },
      skill: (skill) => {
        skills.push(skill);
      },
      tool: (tool) => {
        tools.push(tool);
      },
    },
    edits: "ignored",
    hooked: (key) => {
      hooks.push(key);
    },
  });

  const ctx = {
    agent: registry.agent,
    app: { version: openCodeVersion },
    command: registry.command,
    event: {
      subscribe: (input?: { types?: readonly string[] }) => {
        subscriptions.push(input?.types ? [...input.types] : "*");
        Latch.openUnsafe(subscribed);

        return Stream.never;
      },
    },
    location: { directory: state },
    permission: { hook: registry.hook("permission") },
    rpc: registry.rpc,
    session: { hook: registry.hook("session") },
    skill: registry.skill,
    storage: {
      get: () => Effect.undefined,
      remove: () => Effect.void,
      scan: () => Effect.succeed({ entries: [] }),
      set: () => Effect.void,
    },
    tool: { hook: registry.hook("tool"), transform: registry.tool.transform },
  };

  const scope = Scope.makeUnsafe();
  // SAFETY: these are the only domains the plugin touches at load; the rest belong to tool and hook bodies.
  const host = fromPartial<HostContext>(ctx);

  try {
    await runPromise(
      plugin
        .effect(host)
        .pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnvRecord(
                isolatedEnv(state, path.join(state, "directorate.json"))
              )
            )
          )
        )
    );

    // The Station subscribes once it holds the lease, from a fiber in the load's scope: let it, before the scope closes.
    // If it never subscribes, the surface comparison reports the missing registration.
    await runPromise(
      Latch.await(subscribed).pipe(Effect.timeoutOption("1 second"))
    );
  } finally {
    await runPromise(Scope.close(scope, Exit.void));
  }

  const agents = [...registry.agents.values()].map((agent) => {
    const { system, ...fields } = decodeJsonObject(structuredClone(agent));

    return { ...fields, system: digest(decodeString(system)) };
  });

  const skillEntries = skills.map((skill) => {
    const { content, ...fields } = decodeSkill(skill);

    return {
      ...fields,
      content: digest(content),
      path: path.relative(packageRoot, fields.path).split(path.sep).join("/"),
    };
  });

  const commandEntries = commands.map(({ description, name }) =>
    description === undefined ? { name } : { description, name }
  );

  const rpcEntries = rpcs.map(({ definition, handlers }) => ({
    handlers: Object.keys(handlers),
    id: definition.id,
    methods: Object.keys(definition.methods),
  }));

  return {
    agents,
    commands: commandEntries,
    hooks,
    rpcs: rpcEntries,
    skills: skillEntries,
    subscriptions,
    tools,
  };
};

const captureRegistrations = async () =>
  await runPromise(
    Scratch.makeScratchDir("directorate-surface-", { realPath: true }).pipe(
      Effect.flatMap((state) =>
        Effect.promise(async () => await captureRegistrationsAt(state))
      ),
      Effect.scoped,
      Effect.provide(NodeFileSystem.layer)
    )
  );

export const captureSurface = async () => {
  const { tools, ...surface } = await captureRegistrations();

  return {
    ...surface,
    tools: tools.map(({ description, input, name, options }) => ({
      description,
      input: decodeJson(Schema.toJsonSchemaDocument(input)),
      name,
      options: options ?? null,
    })),
  };
};

export const captureToolInput = async (name: string) => {
  const { tools } = await captureRegistrations();

  return tools.find((tool) => tool.name === name)?.input;
};

if (import.meta.main) {
  const target = path.join(import.meta.dirname, "stored/surface.json");

  const formatted = Bun.spawnSync(
    [process.execPath, "run", "oxfmt", "--stdin-filepath", target],
    {
      cwd: packageRoot,
      stderr: "inherit",
      stdin: Buffer.from(
        `${JSON.stringify(await captureSurface(), null, 2)}\n`
      ),
    }
  );

  if (!formatted.success) {
    throw new Error("Could not format the surface golden");
  }

  await Bun.write(target, formatted.stdout);
}
