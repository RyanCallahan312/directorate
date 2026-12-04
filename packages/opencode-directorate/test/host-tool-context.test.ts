import { test } from "bun:test";
import assert from "node:assert/strict";

import { Effect, Schema } from "effect";

import { fakeHost, hostWorld } from "./blackbox/fake-host.ts";
import { observeContext } from "./host-tool-context/probe.ts";
import trace from "./host-tool-context/trace.json" with { type: "json" };

test("OpenCode 2.4.4 compatibility: the fake delivers the real tool context shape to an executor", async () => {
  const fake = fakeHost({
    deny: () => false,
    directory: import.meta.dirname,
    now: () => 0,
    release: (held) => held,
    releaseEffect: (held) => held,
    run: Effect.runPromise,
    session: (name) => `ses_${name}`,
    world: hostWorld(),
  });

  await Effect.runPromise(
    fake.context.tool.transform((editor) => {
      editor.add({
        execute: (_input, context) =>
          observeContext(context).pipe(
            Effect.map((seen) => ({ content: JSON.stringify(seen) }))
          ),
        input: Schema.Struct({}),
        name: "context_witness",
      });
    })
  );

  const result = await fake.call("context_witness", {}, "build", "witness");

  assert.strictEqual(fake.context.app.version, trace.host.version);
  assert.deepStrictEqual(JSON.parse(result.content), trace.observed);
});
