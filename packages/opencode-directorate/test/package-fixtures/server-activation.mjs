import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import plugin from "@rc312/opencode-directorate";
import { Effect, Stream } from "effect";

const commands = new Map();

const host = {
  agent: { transform: () => Effect.void },
  command: {
    transform: (edit) =>
      Effect.sync(() =>
        edit({
          add: ({ name, description }) => commands.set(name, description),
        })
      ),
  },
  event: { subscribe: () => Stream.never },
  location: { directory: process.cwd() },
  permission: { hook: () => Effect.void },
  rpc: { register: () => Effect.void },
  session: { hook: () => Effect.void },
  skill: { transform: () => Effect.void },
  tool: { hook: () => Effect.void, transform: () => Effect.void },
};

await Effect.runPromise(Effect.scoped(plugin.effect(host)));

const description = commands.get("directorate-review");

assert.ok(description, "server activation registered /directorate-review");

console.log(`${process.pid} ${randomUUID()} ${description}`);
