// Record registrations before the fake host files them by name, so a duplicate remains visible. Agent transforms
// are edits, so capture the resulting agent definitions instead. surface.test.ts decides which order matters;
// event subscriptions start in forked fibers, independently of hook installation.
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import type { Rpc, Skill } from "@opencode/plugin/effect";
import type { CommandDefinition } from "@opencode/plugin/effect/command";
import { ConfigProvider, Effect, Exit, Schema, Scope, Stream } from "effect";

import { hostRegistry } from "./blackbox/registry.ts";
import { isolatedEnv } from "./env.ts";
import { runPromise } from "./memory-log.ts";
import { openCodeVersion } from "./tool-context.ts";

const { default: plugin } = await import("../src/index.ts");

type HostContext = Parameters<typeof plugin.effect>[0];

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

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
  input: Schema.Top;
  name: string;
  options?: Schema.Json;
}

/** Resolves once `done` holds, looking every 5 ms for at most a second. */
const subscribed = async (done: () => boolean, tries = 200): Promise<void> => {
  if (done() || tries === 0) {
    return;
  }

  await delay(5);

  return subscribed(done, tries - 1);
};

/** Loads the plugin against a host that only records what it is handed, and returns the surface as JSON. */
export const captureSurface = async () => {
  const hooks: string[] = [];
  const subscriptions: Schema.Json[] = [];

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

  const state = realpathSync(
    mkdtempSync(path.join(tmpdir(), "directorate-surface-"))
  );

  const ctx = {
    agent: registry.agent,
    app: { version: openCodeVersion },
    command: registry.command,
    event: {
      subscribe: (input?: { types?: readonly string[] }) => {
        subscriptions.push(input?.types ? [...input.types] : "*");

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
  const host = Object.assign(Object.create(null) as HostContext, ctx);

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
    await subscribed(() => subscriptions.length > 0);
  } finally {
    await runPromise(Scope.close(scope, Exit.void));
    rmSync(state, { force: true, recursive: true });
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

  const toolEntries = tools.map(({ description, input, name, options }) => ({
    description,
    input: decodeJson(Schema.toJsonSchemaDocument(input)),
    name,
    options: options ?? null,
  }));

  return {
    agents,
    commands: commandEntries,
    hooks,
    rpcs: rpcEntries,
    skills: skillEntries,
    subscriptions,
    tools: toolEntries,
  };
};

if (import.meta.main) {
  const target = fileURLToPath(new URL("stored/surface.json", import.meta.url));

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
