import { afterEach, test } from "bun:test";
// The door's lockdown check and its NotOwner and Lockdown refusals read only the name a ToolCall carries, so every tool
// must hand the door the name it registered under. The adapter hands each body that name; this registers every tool,
// as the plugin does, against a door that records what reaches it.
import assert from "node:assert/strict";

import * as NodePath from "@effect/platform-node/NodePath";
import type { Plugin } from "@opencode/plugin/effect";
import { Agent } from "@opencode/schema/agent";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { fromPartial } from "@total-typescript/shoehorn";
import { Clock, ConfigProvider, Effect, Layer, Path, Schema } from "effect";
import { TestClock } from "effect/testing";

import { platformLayer } from "../../src/composition.ts";
import {
  ReviewObservation,
  settleBeforeReport,
  waitTool,
} from "../../src/dispatch/dispatch.ts";
import { ledgerTools } from "../../src/ledger/ledger.ts";
import {
  bindHostAdapter,
  Host,
  ToolCatalog,
} from "../../src/platform/platform.ts";
import { ActiveSeal, exportTools } from "../../src/records/records.ts";
import { registerReport } from "../../src/report/report.ts";
import { ReviewCapture } from "../../src/review/capture.ts";
import { reviewTools, SessionMarkers } from "../../src/review/review.ts";
import { isToolCall } from "../../src/seal/door.ts";
import type { ToolCall } from "../../src/seal/door.ts";
import {
  ChangeMaps,
  readTools,
  ReviewDoor,
  SessionRouting,
} from "../../src/seal/seal.ts";
import { configureTool } from "../../src/settings/settings.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { makeTestDir } from "../scratch.ts";
import { stubToolContext } from "../tool-context.ts";

afterEach(verifyLogs);

type ToolEditor = Parameters<
  Parameters<Plugin.Context["tool"]["transform"]>[0]
>[0];

const SEAL = "directorate-20260101000000-abcdef";

/** Lets event-loop and file work in flight finish without waiting on the wall clock. */
const settle = Effect.fnUntraced(function* settle(done: () => boolean) {
  for (let turns = 0; turns < 20 && !done(); turns += 1) {
    yield* Effect.yieldNow;
  }
});

/** Input each door-guarded tool decodes, so its body runs as far as the door. */
const guarded = new Map(
  Object.entries({
    directorate_coverage: {
      disposition: "skipped",
      note: "generated",
      regions: ["r1"],
      seal: SEAL,
    },
    directorate_diff: { seal: SEAL },
    directorate_ledger_add: {
      consequence: "c",
      evidence: ["a.ts:1"],
      kind: "defect",
      lens: "correctness",
      line: 1,
      path: "a.ts",
      quote: "const value = 1;",
      seal: SEAL,
      severity: "minor",
      trigger: "t",
    },
    directorate_ledger_return: {
      seal: SEAL,
      call: "worker",
      unreached: ["F1"],
    },
    directorate_ledger_verdict: {
      evidence: ["a.ts:1"],
      id: "e1",
      rationale: "r",
      seal: SEAL,
      verdict: "refuted",
    },
    directorate_intent: { seal: SEAL },
    directorate_note: { kind: "limit", seal: SEAL, text: "t" },
    directorate_report: { seal: SEAL },
    directorate_wait: { seal: SEAL },
  })
);

test("every door-guarded tool hands the door the name it registered under", async () => {
  const state = makeTestDir("directorate-tool-name-");
  const paths = Effect.runSync(Path.Path.pipe(Effect.provide(NodePath.layer)));
  const reached: { call: ToolCall; tool: string }[] = [];
  const registered: Tool.Info[] = [];
  let running = "";

  /** Records the call and stops: what the tool body did before the door is all this test reads. */
  const door = (_sealId: string, call: ToolCall) =>
    Effect.sync(() => reached.push({ call, tool: running })).pipe(
      Effect.andThen(
        Effect.sync(() => {
          throw new Error("stopped at the door");
        })
      )
    );

  const toolDoor = {
    mutate: (id, writer) =>
      isToolCall(writer)
        ? door(id, writer)
        : Effect.sync(() => {
            throw new Error(
              "a guarded tool must reach the door with a ToolCall"
            );
          }),
    read: door,
    report: door,
  } satisfies Partial<ReviewDoor["Service"]>;

  // SAFETY: registration and the adapter use only permission.assert; nothing here registers hooks.
  const host = fromPartial<Plugin.Context>({
    permission: { assert: () => Effect.void },
  });

  const activeSeal = ActiveSeal.of({
    active: () => Effect.undefined,
    claimed: () => Effect.succeed(false),
    directory: () => Effect.undefined,
    quiesced: (_seal, body) => body,
  });

  const layer = Layer.mergeAll(
    Layer.mock(ReviewDoor, toolDoor),
    Layer.mock(ReviewCapture, {}),
    Layer.mock(ChangeMaps, {}),
    Layer.mock(ReviewObservation, {}),
    Layer.mock(SessionMarkers, {
      clearWith: () => Effect.void,
      recordedMarker: () => Effect.undefined,
    }),
    Layer.mock(SessionRouting, { directory: () => Effect.undefined }),
    Layer.succeed(Host, host),
    Layer.succeed(ActiveSeal, activeSeal)
  ).pipe(
    Layer.provideMerge(
      platformLayer.pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              DIRECTORATE_SETTINGS: paths.join(state, "directorate.json"),
              DIRECTORATE_STATE_DIR: state,
            })
          )
        )
      )
    )
  );

  await runPromise(
    Effect.gen(function* registerEvery() {
      yield* TestClock.setTime(
        yield* TestClock.withLive(Clock.currentTimeMillis)
      );
      const { tools } = yield* bindHostAdapter<Layer.Success<typeof layer>>();

      const report = yield* registerReport();

      const { tools: sealTools } = yield* reviewTools(report.abandon);

      // The composition root's registrations, in its order.
      const toolList = yield* tools((tool) => {
        readTools(tool);
        ledgerTools(tool);
        configureTool(tool);
        exportTools(tool);
        sealTools(tool);
        report.reportTool(tool, settleBeforeReport);
        waitTool(tool);
      });

      // SAFETY: the adapter only adds tools.
      toolList(
        fromPartial<ToolEditor>({
          add: (definition: Tool.Info) => registered.push(definition),
        })
      );

      for (const definition of registered) {
        running = definition.name;

        // Every input here decodes to itself, so the body gets it as the host would hand it over.
        const call = yield* definition
          .execute(guarded.get(definition.name) ?? { seal: SEAL }, {
            agent: Agent.ID.make("directorate_liaison"),
            id: Tool.CallID.make("c"),
            messageID: SessionMessage.ID.make("msg_m"),
            ...stubToolContext,
            sessionID: Session.ID.make("ses_lead"),
          })
          .pipe(Effect.exit, Effect.forkChild);

        // A body that waits on a delay (directorate_seal's Binding, idle until it is released) waits on the test
        // clock, not the wall clock: whatever real work the call has in flight settles first, then the clock steps a
        // second, until the call ends.
        for (;;) {
          yield* settle(() => call.pollUnsafe() !== undefined);

          if (call.pollUnsafe() !== undefined) {
            break;
          }

          yield* TestClock.adjust("1 second");
        }
      }
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(TestClock.layer()))))
  );

  const names = registered.map(({ name }) => name);

  for (const name of guarded.keys()) {
    assert.ok(names.includes(name), `${name} is registered`);
  }

  assert.deepEqual(
    reached.map(({ tool }) => tool),
    names.filter((name) => guarded.has(name))
  );

  for (const { call, tool } of reached) {
    assert.equal(call.tool, tool);
  }
});

test("the tool transform registers once and adds the same tools, in order, to every editor", async () => {
  let registrations = 0;
  const editors: Tool.Info[][] = [[], []];

  // SAFETY: the adapter uses only permission.assert.
  const host = fromPartial<Plugin.Context>({
    permission: { assert: () => Effect.void },
  });

  const replies = await runPromise(
    Effect.gen(function* transformTwice() {
      const { tools } = yield* bindHostAdapter<never>();

      const toolList = yield* tools((tool) => {
        registrations += 1;

        for (const name of ["directorate_one", "directorate_two"]) {
          tool({
            description: name,
            *execute(_, _c, registered) {
              return yield* Effect.succeed({ content: registered });
            },
            input: Schema.Struct({}),
            name,
          });
        }
      });

      for (const registered of editors) {
        // SAFETY: the adapter only adds tools.
        toolList(
          fromPartial<ToolEditor>({
            add: (definition: Tool.Info) => registered.push(definition),
          })
        );
      }

      return yield* Effect.forEach(
        editors.flat(),
        (definition) =>
          definition
            .execute(
              {},
              {
                agent: Agent.ID.make("build"),
                id: Tool.CallID.make("c"),
                messageID: SessionMessage.ID.make("msg_m"),
                ...stubToolContext,
                sessionID: Session.ID.make("ses_lead"),
              }
            )
            .pipe(
              Effect.map((reply) =>
                Schema.decodeUnknownSync(Schema.String)(reply.content)
              )
            ),
        { concurrency: 1 }
      );
    }).pipe(
      Effect.provide(Layer.merge(Layer.succeed(Host, host), ToolCatalog.layer))
    )
  );

  const [first = [], second = []] = editors;

  assert.equal(registrations, 1);
  assert.deepEqual(
    second.map(({ name }) => name),
    ["directorate_one", "directorate_two"]
  );
  assert.deepEqual(
    first.map(({ name }) => name),
    second.map(({ name }) => name)
  );
  assert.ok(first.every((definition, i) => definition !== second[i]));
  assert.deepEqual(replies, [
    "directorate_one",
    "directorate_two",
    "directorate_one",
    "directorate_two",
  ]);
});
