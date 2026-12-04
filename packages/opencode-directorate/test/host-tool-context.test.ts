import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { SessionMessage } from "@opencode/schema/session-message";
import { ConfigProvider, Effect, Fiber, Schema, Stream } from "effect";

import directorate from "../src/index.ts";
import { fakeHost, hostWorld, present } from "./blackbox/fake-host.ts";
import type {
  PermissionHookEvent,
  SessionHookEvent,
} from "./blackbox/fake-host.ts";
import { isolatedEnv } from "./env.ts";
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
import { withShipHost } from "./ship-property-support.ts";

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
    release: (held) => held,
    releaseEffect: (held) => held,
    run: Effect.runPromise,
    session: (name) => `ses_${name}`,
    world,
  });

test("the published host witness and both host doubles track the installed OpenCode plugin version", async () => {
  const installed = await Bun.file(
    new URL("../../package.json", import.meta.resolve("@opencode/plugin"))
  ).json();

  assert.strictEqual(trace.host.package, "@opencode/core");
  assert.strictEqual(trace.host.version, releasePin.opencode);
  assert.strictEqual(installed.version, releasePin.opencode);
  assert.strictEqual(makeFake().context.app.version, releasePin.opencode);
});

test("Directorate activates and registers commands, tools, and entry hooks under both loaders", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "directorate-fake-witness-")
  );

  try {
    const { commands, context, hooks, tools } = makeFake(
      hostWorld(),
      directorate.id,
      directory
    );

    // SAFETY: the fake supplies every capability Directorate uses at activation.
    const host = Object.assign(
      Object.create(null) as Parameters<typeof directorate.effect>[0],
      context
    );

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
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("the black-box host registers the probes by name and dispatches the tool with the published executor context", async () => {
  const fake = makeFake();
  await Effect.runPromise(
    fake.context.command.transform((editor) => editor.add(commandWitness))
  );
  await Effect.runPromise(
    fake.context.tool.transform((editor) => editor.add(toolWitness))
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

test("the Ship property host delivers the published tool context and paged storage contract", async () => {
  await Effect.runPromise(
    Effect.gen(function* witnessShipHost() {
      const result = yield* withShipHost(
        import.meta.dirname,
        (host) =>
          Effect.gen(function* setup() {
            assert.strictEqual(host.app.version, releasePin.opencode);
            yield* host.tool.transform((editor) => editor.add(toolWitness));
            yield* writeStorage(host.storage);
            assert.deepStrictEqual(
              yield* readStorage(host.storage),
              trace.observed.storage
            );
            assert.deepStrictEqual(
              yield* observeDefaultPagination(host.storage),
              trace.observed.defaultPagination
            );
            assert.deepStrictEqual(
              yield* instructionRoundTrip(host.session.instructions.entry).pipe(
                Effect.orDie
              ),
              trace.observed.instructions
            );
          }),
        (host) =>
          host.call(
            toolWitness.name,
            { text: "registered" },
            "build",
            sessionID
          )
      );

      assert.deepStrictEqual(JSON.parse(result.content), trace.observed.tool);
    })
  );
});

test("session and permission hook mutations reach the next handler, and disposal removes registrations", async () => {
  const fake = makeFake();
  const seen: string[] = [];

  const registrations = await Effect.runPromise(
    Effect.forEach(["first", "second"], (label) =>
      Effect.all([
        fake.context.session.hook("context", (event) => {
          assert.ok("system" in event);

          return recordSessionContext(label, seen)(event);
        }),
        fake.context.permission.hook("evaluate", (event) => {
          assert.ok("resources" in event);

          return recordPermission(label, seen)(event);
        }),
      ])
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
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true })
        );

      const original = yield* admit("msg_first", "first", "steer");
      const duplicate = yield* admit("msg_first", "replacement", "queue");
      fake.bus.post({
        type: "session.inbox.cancelled",
        data: { inboxID: original.id, sessionID },
      });
      const other = yield* admit("msg_second", "second", "queue");
      const items = yield* Fiber.join(received);
      const pending = yield* fake.context.session.context({ sessionID });

      yield* Effect.promise(() => fake.promote(other, false));

      const history = yield* fake.context.session.context({ sessionID });

      return {
        deliveries: [original.delivery, duplicate.delivery, other.delivery],
        events: items.map(({ type, data }) => {
          const { inboxID, item } = Schema.decodeUnknownSync(Enqueued)(data);

          return { type, id: inboxID, text: item.payload.text };
        }),
        history: {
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
