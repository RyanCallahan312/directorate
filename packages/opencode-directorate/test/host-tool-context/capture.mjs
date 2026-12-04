import assert from "node:assert/strict";

import { AISDK } from "@opencode/core/aisdk";
import { App } from "@opencode/core/app";
import { Artifact } from "@opencode/core/artifact";
import { Automation } from "@opencode/core/automation";
import { Bus } from "@opencode/core/bus";
import { Command } from "@opencode/core/command";
import { Database } from "@opencode/core/database/database";
import { Environment } from "@opencode/core/environment/index";
import { Flag } from "@opencode/core/flag";
import { Generate } from "@opencode/core/generate";
import { Image } from "@opencode/core/image";
import { Integration } from "@opencode/core/integration";
import { Location } from "@opencode/core/location";
import { LocationServiceMap } from "@opencode/core/location-service-map";
import { Mcp } from "@opencode/core/mcp/index";
import { Model } from "@opencode/core/model";
import { Permission } from "@opencode/core/permission";
import { PersistentPty } from "@opencode/core/persistent-pty";
import { Plugin } from "@opencode/core/plugin";
import { PluginHooks } from "@opencode/core/plugin/hooks";
import { ProjectTable } from "@opencode/core/project/sql";
import { Provider } from "@opencode/core/provider";
import { PushList } from "@opencode/core/push/list";
import { PushSender } from "@opencode/core/push/sender";
import { Reference } from "@opencode/core/reference";
import { Session } from "@opencode/core/session";
import { SessionInbox } from "@opencode/core/session/inbox";
import { SessionProjector } from "@opencode/core/session/projector";
import { SessionTable } from "@opencode/core/session/sql";
import { SessionStore } from "@opencode/core/session/store";
import { Tool } from "@opencode/core/tool";
import { Vcs } from "@opencode/core/vcs";
import { WebSearch } from "@opencode/core/websearch";
import { Worktree } from "@opencode/core/worktree";
import { WorktreeStrategies } from "@opencode/core/worktree/strategies";
import { Plugin as Definition } from "@opencode/plugin/effect";
import { Agent } from "@opencode/schema/agent";
import { Project } from "@opencode/schema/project";
import { SessionMessage } from "@opencode/schema/session-message";
import { Node } from "@opencode/util/effect/app-node";
import { LayerNode } from "@opencode/util/effect/layer-node";
import { Effect, Exit, Fiber, Layer, Logger, Stream } from "effect";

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
} from "./probe.ts";
import directorate from "./src/index.ts";

const host = await Bun.file("node_modules/@opencode/core/package.json").json();
const directory = process.cwd();

// Replace services outside the witness with strict mocks: exercising an
// unimplemented capability defects. The actual loader builds Plugin.Context.
const offline = [
  AISDK,
  Artifact,
  Automation,
  Generate,
  Image,
  LocationServiceMap,
  Mcp,
  Model,
  Permission,
  PersistentPty,
  Provider,
  PushList,
  PushSender,
  Reference,
  Vcs,
  WebSearch,
  Worktree,
  WorktreeStrategies,
];

const runtime = LayerNode.compile(
  LayerNode.group([
    Plugin.node,
    PluginHooks.node,
    Tool.node,
    Command.node,
    Bus.node,
    Database.node,
    SessionInbox.node,
    SessionProjector.node,
  ]),
  {
    replacements: [
      ...offline.map(({ node, Service }) =>
        node.replace(Layer.mock(Service, {}))
      ),
      App.node.replace(App.layer({ version: host.version })),
      Bus.node.replace(Bus.configured({ persist: true })),
      Flag.node.replace(Flag.testLayer()),
      Environment.node.replace(
        Layer.succeed(Environment.Service, { local: false })
      ),
      Integration.node.replace(
        Layer.succeed(Integration.Service, {
          connection: {},
          oauth: {},
        })
      ),
      Location.node.replace(
        Layer.succeed(Location.Service, {
          directory,
          project: { id: Project.ID.global, directory, canonical: directory },
        })
      ),
      // Keep model execution out of admission. The real store verifies
      // sessions for the real instruction entry service.
      Session.node.replace(
        Node.makeGlobalNode({
          service: Session.Service,
          layer: Layer.effect(
            Session.Service,
            SessionStore.Service.pipe(
              Effect.map((store) => ({
                context: store.context,
                get: (id) =>
                  store.get(id).pipe(
                    Effect.tap((info) =>
                      Effect.sync(() => {
                        assert.ok(info);
                      })
                    )
                  ),
              }))
            )
          ),
          deps: [SessionStore.node],
        })
      ),
    ],
  }
);

const witness = (id, revision, effect) => ({
  ...Definition.define({ id, effect }),
  revision,
});

const observed = await Effect.runPromise(
  Effect.gen(function* capture() {
    const plugins = yield* Plugin.Service;
    const hooks = yield* PluginHooks.Service;
    const tools = yield* Tool.Service;
    const commands = yield* Command.Service;
    const { db } = yield* Database.Service;
    const inbox = yield* SessionInbox.Service;

    yield* db
      .insert(ProjectTable)
      .values({
        id: Project.ID.global,
        worktree: directory,
        sandboxes: [],
      })
      .run();
    yield* db
      .insert(SessionTable)
      .values(
        [
          { id: sessionID, slug: "witness", title: "Witness" },
          { id: "ses_other", slug: "other", title: "Other" },
        ].map((session) => ({
          ...session,
          directory,
          project_id: Project.ID.global,
          time_created: 0,
          time_updated: 0,
          version: host.version,
        }))
      )
      .run();

    const seen = [];
    let context;

    const setup = (label, ctx) =>
      Effect.gen(function* register() {
        yield* ctx.session.hook("context", recordSessionContext(label, seen));
        yield* ctx.permission.hook("evaluate", recordPermission(label, seen));
      });

    const primary = (revision) =>
      witness("witness", revision, (ctx) =>
        Effect.gen(function* register() {
          context = ctx;
          yield* setup("first", ctx);
          yield* ctx.command.transform((editor) => editor.add(commandWitness));
          yield* ctx.tool.transform((editor) => editor.add(toolWitness));
        })
      );

    const secondary = witness("witness-other", "1", (ctx) =>
      setup("second", ctx).pipe(
        Effect.andThen(ctx.storage.set("ship:z", { value: "other" }))
      )
    );

    yield* plugins.activate([primary("1"), secondary]);
    const inventory = yield* plugins.list();
    assert.deepEqual(
      inventory.map(({ id, state }) => [id, state.status]),
      [
        ["witness", "active"],
        ["witness-other", "active"],
      ]
    );
    assert.ok(context);
    const { storage, session } = context;
    yield* writeStorage(storage);
    const defaultPagination = yield* observeDefaultPagination(storage);

    const instructions = yield* instructionRoundTrip(
      session.instructions.entry
    );

    const model = {
      sessionID,
      agent: "build",
      messages: [],
      system: [],
      tools: {},
    };

    const permission = {
      sessionID,
      action: "task",
      resources: [],
      effect: "ask",
    };

    const modelResult = yield* hooks.trigger("session", "context", model);

    const permissionResult = yield* hooks.trigger(
      "permission",
      "evaluate",
      permission
    );

    const hookTrace = {
      permission: {
        message: permission.message,
        sameEvent: permissionResult === permission,
      },
      seen: [...seen],
      session: { sameEvent: modelResult === model, system: model.system },
    };

    const snapshot = yield* tools.snapshot();

    const registration = {
      command: (yield* commands.get(commandWitness.name))?.name,
      tool: (yield* tools.list()).find(({ name }) => name === toolWitness.name)
        ?.name,
    };

    assert.deepEqual(registration, {
      command: commandWitness.name,
      tool: toolWitness.name,
    });

    const result = yield* snapshot.execute({
      agent: Agent.ID.make("build"),
      call: {
        id: "call_witness",
        input: { text: "registered" },
        name: toolWitness.name,
        type: "tool-call",
      },
      messageID: SessionMessage.ID.make("msg_witness"),
      sessionID,
    });

    // Pull the live subscription before publishing. Subscribe only to
    // admissions; cancellation events must not appear.
    const admission = (impl) =>
      inbox.admit({
        id: SessionMessage.ID.make(impl.id),
        sessionID,
        item: {
          type: "synthetic",
          delivery: impl.delivery,
          payload: { text: impl.text },
        },
      });

    const enqueued = yield* Effect.scoped(
      Effect.gen(function* subscribe() {
        const received = yield* context.event
          .subscribe({
            types: ["session.inbox.enqueued"],
          })
          .pipe(
            Stream.take(3),
            Stream.runCollect,
            Effect.forkChild({ startImmediately: true })
          );

        const original = yield* admission({
          id: "msg_first",
          text: "first",
          delivery: "steer",
        });

        const duplicate = yield* admission({
          id: "msg_first",
          text: "replacement",
          delivery: "queue",
        });

        yield* inbox.cancel({ id: original.id, sessionID });

        const other = yield* admission({
          id: "msg_second",
          text: "second",
          delivery: "queue",
        });

        const retried = yield* admission({
          id: "msg_first",
          text: "retried after cancellation",
          delivery: "steer",
        });

        const items = yield* Fiber.join(received);
        const pending = yield* session.context({ sessionID });

        yield* inbox.promote(sessionID, "input");
        const firstPromotion = yield* session.context({ sessionID });
        yield* inbox.promote(sessionID, "input");

        const history = yield* session.context({ sessionID });

        return {
          deliveries: [
            original.delivery,
            duplicate.delivery,
            other.delivery,
            retried.delivery,
          ],
          events: items.map(({ type, data }) => ({
            type,
            id: data.inboxID,
            text: data.item.payload.text,
          })),
          history: {
            firstPromotion: firstPromotion.map(({ id }) => id),
            pending: pending.map(({ id }) => id),
            promoted: history.map(({ id, text, type }) => ({ id, text, type })),
          },
          retained: duplicate.payload.text,
        };
      })
    );

    yield* plugins.activate([primary("2"), secondary]);
    assert.ok(context);
    const reloaded = yield* readStorage(context.storage);
    yield* plugins.activate([]);
    const disposed = !(yield* hooks.has("session", "context"));
    assert.deepEqual(yield* commands.list(), []);
    assert.deepEqual(yield* tools.list(), []);

    yield* plugins.activate([{ ...directorate, revision: "working-tree" }]);
    const [installed] = yield* plugins.list();
    assert.equal(installed?.id, directorate.id);
    assert.equal(installed.state.status, "active");
    const registeredCommands = yield* commands.list();
    const registeredTools = yield* tools.list();

    const activation = {
      activated: true,
      commandsWithoutSlash: registeredCommands.every(
        ({ name }) => !name.startsWith("/")
      ),
      contextHook: yield* hooks.has("session", "context"),
      hasCommands: registeredCommands.length > 0,
      hasTools: registeredTools.length > 0,
      permissionHook: yield* hooks.has("permission", "evaluate"),
    };

    assert.ok(activation.hasCommands && activation.hasTools);

    yield* plugins.close(Exit.void);

    return {
      activation,
      defaultPagination,
      enqueued,
      hooks: { ...hookTrace, disposed },
      instructions,
      registration,
      storage: reloaded,
      tool: result.output,
    };
  }).pipe(
    Effect.scoped,
    Effect.provide(runtime),
    Effect.provide(
      Logger.layer([
        Logger.make((entry) => {
          // These are normal SQLite initialization messages, not diagnostics.
          if (
            entry.logLevel !== "Info" ||
            ![
              "database schema bootstrap started",
              "database schema bootstrap completed",
            ].includes(entry.message[0])
          ) {
            Logger.consolePretty().log(entry);
          }
        }),
      ])
    ),
    Effect.timeout("10 seconds")
  )
);

process.stdout.write(
  `${JSON.stringify(
    {
      host: { package: host.name, version: host.version },
      observed,
    },
    null,
    2
  )}\n`
);
