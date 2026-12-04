import { Flag } from "@opencode/core/flag";
import { Image } from "@opencode/core/image";
import { Permission } from "@opencode/core/permission";
import { Tool } from "@opencode/core/tool";
import { Agent } from "@opencode/schema/agent";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { LayerNode } from "@opencode/util/effect/layer-node";
import { Effect, Layer, Schema } from "effect";

import { observeContext } from "./probe.ts";

// Wire the real registry like upstream's tool-registry tests, without a
// Location or credentials. These replacements do not construct a tool context.
const registry = LayerNode.compile(Tool.node, {
  replacements: [
    Flag.node.replace(Flag.testLayer()),
    Image.node.replace(Layer.mock(Image.Service, {})),
    Permission.node.replace(Layer.mock(Permission.Service, {})),
  ],
});

const host = await Bun.file("node_modules/@opencode/core/package.json").json();

const observed = await Effect.runPromise(
  Effect.gen(function* invokeProbe() {
    const tools = yield* Tool.Service;

    yield* tools.transform((editor) => {
      editor.add({
        description: "Observe the tool's actual runtime context",
        execute: (_input, context) =>
          observeContext(context).pipe(Effect.map((output) => ({ output }))),
        input: Schema.Struct({}),
        name: "context_witness",
        options: { codemode: false },
        output: Schema.Json,
      });
    });

    const snapshot = yield* tools.snapshot();

    const result = yield* snapshot.execute({
      agent: Agent.ID.make("build"),
      call: { id: "c", input: {}, name: "context_witness", type: "tool-call" },
      messageID: SessionMessage.ID.make("msg_witness"),
      sessionID: Session.ID.make("ses_witness"),
    });

    return result.output;
  }).pipe(Effect.scoped, Effect.provide(registry))
);

const trace = {
  host: {
    commit: "5b84793faccfc258d866080ae3d9bdc3586c6ae9",
    package: host.name,
    version: host.version,
  },
  observed,
};

process.stdout.write(`${JSON.stringify(trace, null, 2)}\n`);
