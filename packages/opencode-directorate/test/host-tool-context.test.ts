import { test } from "bun:test";
import assert from "node:assert/strict";
import path from "node:path";

import { SessionMessage } from "@opencode/schema/session-message";
import { fromPartial } from "@total-typescript/shoehorn";
import { ConfigProvider, Effect, Fiber, Schema, Stream } from "effect";

import directorate from "../src/index.ts";
import { fakeHost, hostWorld, present } from "./blackbox/fake-host.ts";
import type {
  PermissionHookEvent,
  SessionHookEvent,
} from "./blackbox/fake-host.ts";
import { isolatedEnv } from "./env.ts";
import { witnessInputs } from "./host-tool-context/inputs.ts";
import {
  commandWitness,
  instructionRoundTrip,
  observeDefaultPagination,
  readStorage,
  recordPermission,
  recordSessionContext,
  sessionID,
  toolWitness,
  writeStorage,
} from "./host-tool-context/probe.ts";
import trace from "./host-tool-context/trace.json" with { type: "json" };
import { releasePin } from "./release-pin.ts";
import { makeTestDir } from "./scratch.ts";

const makeFake = (
  world = hostWorld(),
  pluginID = "directorate",
  directory = import.meta.dirname
) =>
  fakeHost({
    deny: () => false,
    directory,
    now: () => 0,
    pluginID,
    release: async (held) => await held,
    releaseEffect: (held) => held.pipe(Effect.as("released" as const)),
    run: Effect.runPromise,
    session: (name) => `ses_${name}`,
    world,
  });

test("the published host witness and both host doubles track the installed OpenCode plugin version", async () => {
  const installed = Schema.decodeSync(
    Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
  )(
    await Bun.file(
      new URL("../../package.json", import.meta.resolve("@opencode/plugin"))
    ).text()
  );

  assert.strictEqual(trace.host.package, "@opencode/core");
  assert.strictEqual(trace.host.version, releasePin.opencode);
  assert.deepStrictEqual(trace.inputs, await witnessInputs());
  assert.strictEqual(installed.version, releasePin.opencode);
  assert.strictEqual(makeFake().context.app.version, releasePin.opencode);
});

test("Directorate activates and registers commands, tools, and entry hooks under both loaders", async () => {
  const directory = makeTestDir("directorate-fake-witness-");

  const { commands, context, hooks, tools } = makeFake(
    hostWorld(),
    directorate.id,
    directory
  );

  // SAFETY: the fake supplies every capability Directorate uses at activation.
  const host = fromPartial<Parameters<typeof directorate.effect>[0]>(context);

  const config = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord(
      isolatedEnv(directory, path.join(directory, "settings.json"))
    )
  );

  await Effect.runPromise(
    directorate.effect(host).pipe(Effect.scoped, Effect.provide(config))
  );

  assert.deepStrictEqual(
    {
      activated: true,
      commandsWithoutSlash: [...commands.keys()].every(
        (name) => !name.startsWith("/")
      ),
      contextHook: hooks["session.context"] !== undefined,
      hasCommands: commands.size > 0,
      hasTools: tools.size > 0,
      permissionHook: hooks["permission.evaluate"] !== undefined,
    },
    trace.observed.activation
  );
});

test("the black-box host registers the probes by name and dispatches the tool with the published executor context", async () => {
  const fake = makeFake();
  await Effect.runPromise(
    fake.context.command.transform((editor) => {
      editor.add(commandWitness);
    })
  );
  await Effect.runPromise(
    fake.context.tool.transform((editor) => {
      editor.add(toolWitness);
    })
  );

  assert.deepStrictEqual(
    {
      command: fake.commands.get(commandWitness.name)?.name,
      tool: fake.tools.get(toolWitness.name)?.name,
    },
    trace.observed.registration
  );

  const result = await fake.call(
    toolWitness.name,
    { text: "registered" },
    "build",
    "witness"
  );

  assert.deepStrictEqual(JSON.parse(result.content), trace.observed.tool);
});

test("session and permission hook mutations reach the next handler, and disposal removes registrations", async () => {
  const fake = makeFake();
  const seen: string[] = [];

  const registrations = await Effect.runPromise(
    Effect.forEach(
      ["first", "second"],
      (label) =>
        Effect.all(
          [
            fake.context.session.hook("context", (event) => {
              assert.ok("system" in event);

              return recordSessionContext(label, seen)(event);
            }),
            fake.context.permission.hook("evaluate", (event) => {
              assert.ok("resources" in event);

              return recordPermission(label, seen)(event);
            }),
          ],
          { concurrency: 1 }
        ),
      { concurrency: 1 }
    )
  );

  const model: SessionHookEvent = {
    sessionID,
    agent: "build",
    messages: [],
    system: [],
    tools: {},
  };

  const permission: PermissionHookEvent = {
    sessionID,
    action: "task",
    resources: [],
    effect: "ask",
  };

  const modelResult = await fake.triggerContext(model);

  const permissionResult = await present(fake.hooks["permission.evaluate"])(
    permission
  );

  await Effect.runPromise(
    Effect.forEach(registrations.flat(), ({ dispose }) => dispose, {
      concurrency: 1,
      discard: true,
    })
  );

  assert.deepStrictEqual(
    {
      disposed: fake.hooks["session.context"] === undefined,
      permission: {
        message: permission.message,
        sameEvent: permissionResult === permission,
      },
      seen,
      session: { sameEvent: modelResult === model, system: model.system },
    },
    trace.observed.hooks
  );
});

test("plugin storage survives reload and re-scoping, and instruction entries remain session-scoped", async () => {
  const world = hostWorld();
  const fake = makeFake(world);
  const other = makeFake(world, "witness-other");

  await Effect.runPromise(writeStorage(fake.context.storage));
  await Effect.runPromise(
    other.context.storage.set("ship:z", { value: "other" })
  );
  const reloaded = makeFake(world);
  assert.deepStrictEqual(
    await Effect.runPromise(readStorage(reloaded.context.storage)),
    trace.observed.storage
  );
  assert.deepStrictEqual(
    await Effect.runPromise(observeDefaultPagination(reloaded.context.storage)),
    trace.observed.defaultPagination
  );
  assert.deepStrictEqual(
    await Effect.runPromise(
      instructionRoundTrip(fake.context.session.instructions.entry)
    ),
    trace.observed.instructions
  );
});

const Enqueued = Schema.Struct({
  inboxID: Schema.String,
  item: Schema.Struct({ payload: Schema.Struct({ text: Schema.String }) }),
});

test("inbox retries retain the original pending item and subscribers receive only matching events in order", async () => {
  const fake = makeFake();

  const admit = (id: string, text: string, delivery: "queue" | "steer") =>
    fake.context.session.synthetic({
      id: SessionMessage.ID.make(id),
      sessionID,
      text,
      delivery,
    });

  const observed = await Effect.runPromise(
    Effect.gen(function* observeAdmissions() {
      const received = yield* fake.context.event
        .subscribe({ types: ["session.inbox.enqueued"] })
        .pipe(
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true })
        );

      const original = yield* admit("msg_first", "first", "steer");
      const duplicate = yield* admit("msg_first", "replacement", "queue");
      fake.cancelInput(sessionID, original.id);

      const other = yield* admit("msg_second", "second", "queue");

      const retried = yield* admit(
        "msg_first",
        "retried after cancellation",
        "steer"
      );

      const items = yield* Fiber.join(received);
      const pending = yield* fake.context.session.context({ sessionID });

      yield* Effect.promise(async () => {
        await present(fake.promoteNext(sessionID, false)).delivery;
      });
      const firstPromotion = yield* fake.context.session.context({ sessionID });
      yield* Effect.promise(async () => {
        await present(fake.promoteNext(sessionID, false)).delivery;
      });

      const history = yield* fake.context.session.context({ sessionID });

      return {
        deliveries: [
          original.delivery,
          duplicate.delivery,
          other.delivery,
          retried.delivery,
        ],
        events: items.map(({ type, data }) => {
          const { inboxID, item } = Schema.decodeUnknownSync(Enqueued)(data);

          return { type, id: inboxID, text: item.payload.text };
        }),
        history: {
          firstPromotion: firstPromotion.map(({ id }) => id),
          pending: pending.map(({ id }) => id),
          promoted: history.map((item) => ({
            id: item.id,
            text: "text" in item ? item.text : null,
            type: item.type,
          })),
        },
        retained: duplicate.payload.text,
      };
    }).pipe(Effect.timeout("2 seconds"))
  );

  assert.deepStrictEqual(observed, trace.observed.enqueued);
});
