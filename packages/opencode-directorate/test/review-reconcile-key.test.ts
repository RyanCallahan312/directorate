import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { Plugin } from "@opencode/plugin/effect";
import { Agent } from "@opencode/schema/agent";
import type { Tool } from "@opencode/schema/tool";
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Schema,
  Stream,
} from "effect";
import type { Path } from "effect";
import { TestClock } from "effect/testing";

import { Dispatch } from "../src/feature/dispatch/lifecycle.ts";
import { LedgerJson } from "../src/feature/ledger/entry.ts";
import { platformLayer } from "../src/index.ts";
import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../src/platform/host-id.ts";
import type { Git, RequestId } from "../src/platform/platform.ts";
import { adapter, Host, Mailroom } from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import { SealJson } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { BackgroundWrite, Sessions } from "../src/seal/seal.ts";
import { readTools } from "../src/seal/tools.ts";
import { bureauLayer, ReviewBureau } from "../src/workflow/review/review.ts";
import {
  finish,
  makeHost,
  newSession,
  start,
} from "./dispatch-property-support.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const A = SealIdSchema.make("directorate-20260101000000-aaaaaa");
const B = SealIdSchema.make("directorate-20260101000000-bbbbbb");
const CHILD = SessionIdSchema.make("ses_reconcile-child");
const LEAD = SessionIdSchema.make("ses_lead");
const T0 = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-01-01T00:00:00Z"));
const encodeSeal = Schema.encodeSync(SealJson);
const encodeLedger = Schema.encodeSync(LedgerJson);

type ToolEditor = Parameters<
  Parameters<Plugin.Context["tool"]["transform"]>[0]
>[0];

const reconcile = (mismatch: boolean) =>
  Effect.gen(function* characterize() {
    yield* TestClock.setTime(T0 + 600);
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "reconcile-key-" });
    const fake = yield* makeHost;
    const child = newSession("directorate_auditor");
    start(child, T0 + 100, {
      at: T0 + 100,
      id: "msg_reconcile_start",
      kind: "input",
      text: "check the patch",
    });
    finish(child, T0 + 200, "succeeded", "msg_reconcile_idle");
    fake.sessions.set(CHILD, child);

    const payload = (key: typeof A, id: typeof A, gen: number) =>
      bareSeal({
        children: [
          Dispatch.make({
            agent: "directorate_auditor",
            call: CallIdSchema.make(`call-${key}`),
            prompt: `check ${key}`,
            session: CHILD,
            startedAt: DateTime.makeUnsafe(T0),
            status: "running",
          }),
        ],
        createdAt: DateTime.makeUnsafe(T0 - 100),
        deadline: DateTime.makeUnsafe(T0 + 600_000),
        description: `payload from ${key}`,
        gen,
        halted: true,
        id,
      });

    const atA = payload(A, mismatch ? B : A, 1);
    const atB = payload(B, B, 2);

    const stored = (key: typeof A) =>
      fs.readFileString(`${dir}/${key}/seal.json`);

    const original = [encodeSeal(atA), encodeSeal(atB)];

    // Only this raw fixture makes the key disagree with the embedded ID; it is not an ordinary write through the door.
    for (const [key, seal] of [
      [A, atA],
      [B, atB],
    ] as const) {
      yield* fs.makeDirectory(`${dir}/${key}`);
      yield* fs.writeFileString(`${dir}/${key}/seal.json`, encodeSeal(seal));
      yield* fs.writeFileString(
        `${dir}/${key}/ledger.json`,
        encodeLedger(emptyLedger)
      );
    }

    const outsideDoor = yield* Deferred.make<true>();
    const releaseEvidence = yield* Deferred.make<true>();
    const insideDoor = yield* Deferred.make<true>();
    const releaseReread = yield* Deferred.make<true>();
    const bHeld = yield* Deferred.make<true>();
    const releaseB = yield* Deferred.make<true>();
    const aAsk = yield* Deferred.make<RequestId>();
    const bAsk = yield* Deferred.make<RequestId>();
    const accepted: RequestId[] = [];
    const answered: [RequestId, unknown][] = [];
    const permissions: string[][] = [];
    let watching = false;
    let historyReads = 0;

    const base: Plugin.Context = fake.host;

    const host: Plugin.Context = {
      ...base,
      permission: {
        ...base.permission,
        assert: ({ action, resources }) =>
          Effect.sync(() => {
            permissions.push([action, ...resources]);
          }),
      },
      session: {
        ...base.session,
        context: (request) =>
          Effect.gen(function* history() {
            const messages = yield* base.session.context(request);

            if (request.sessionID === CHILD) {
              historyReads += 1;

              if (historyReads === 2) {
                yield* Deferred.succeed(outsideDoor, true);
                yield* Deferred.await(releaseEvidence);
              } else if (historyReads === 3) {
                yield* Deferred.succeed(insideDoor, true);
                yield* Deferred.await(releaseReread);
              }
            }

            return messages;
          }),
      },
    };

    // Observe channels and admission receipts without substituting a Pump, actor, request, or reply.
    const observed = Layer.effect(
      Mailroom,
      Mailroom.use((mailroom) =>
        Effect.succeed({
          ...mailroom,
          office: (spec) =>
            mailroom
              .office({
                ...spec,
                accepted: (snapshot) => {
                  const id = spec.accepted(snapshot);

                  if (watching && id !== undefined) {
                    accepted.push(id);
                  }

                  return id;
                },
              })
              .pipe(
                Effect.map((office) => {
                  const ask: typeof office.ask = (channel, key, event) => {
                    if (!watching || (key !== A && key !== B)) {
                      return office.ask(channel, key, event);
                    }

                    const opened = key === A ? aAsk : bAsk;

                    return office
                      .ask(
                        {
                          ...channel,
                          open: (id) =>
                            channel
                              .open(id)
                              .pipe(
                                Effect.tap(() => Deferred.succeed(opened, id))
                              ),
                        },
                        key,
                        event
                      )
                      .pipe(
                        Effect.tap((answer) =>
                          Deferred.await(opened).pipe(
                            Effect.map((id) => answered.push([id, answer]))
                          )
                        )
                      );
                  };

                  return { ...office, ask };
                })
              ),
        })
      )
    ).pipe(Layer.provideMerge(platformLayer));

    yield* Effect.gen(function* schedule() {
      const store = yield* Records;
      const bureau = yield* ReviewBureau;
      const sessions = yield* Sessions;

      const transform = yield* (yield* adapter<
        Sessions | Records | Git | FileSystem.FileSystem | Path.Path
      >()).tools(readTools);

      const tools: Tool.Info[] = [];

      // SAFETY: the adapter only adds tool definitions to the host editor.
      transform(
        Object.assign(Object.create(null) as ToolEditor, {
          add: (tool: Tool.Info) => tools.push(tool),
        })
      );

      const diff = tools.find((tool) => tool.name === "directorate_diff");
      assert.ok(diff);

      assert.equal(encodeSeal(yield* store.load(A)), original[0]);
      assert.equal(encodeSeal((yield* store.open(A)).seal), original[0]);

      const blocker = yield* Effect.forkChild(
        sessions.mutate(B, BackgroundWrite.make({}), ({ seal }) =>
          Effect.gen(function* holdB() {
            assert.equal(encodeSeal(seal), original[1]);
            yield* Deferred.succeed(bHeld, true);
            yield* Deferred.await(releaseB);

            return { out: seal.description };
          })
        )
      );

      yield* Deferred.await(bHeld);
      watching = true;
      yield* bureau.arm(T0 + 600);
      yield* bureau.adopt(A);
      yield* Deferred.await(outsideDoor);

      const aStates = bureau
        .states(A)
        .pipe(Stream.runHead, Effect.map(Option.getOrUndefined));

      assert.ok(
        (yield* aStates)?.some((state) => state.endsWith(".reconciling"))
      );

      const competing = yield* Effect.forkChild(
        diff.execute(
          { regions: ["absent"], seal: A },
          {
            agent: Agent.ID.make("directorate_liaison"),
            id: CallIdSchema.make("call-competing-diff"),
            messageID: MessageIdSchema.make("msg_competing_diff"),
            progress: () => Effect.void,
            sessionID: LEAD,
          }
        )
      );

      const toolId = yield* Deferred.await(aAsk);
      assert.deepEqual(permissions, [["directorate_diff", A]]);
      yield* Deferred.succeed(releaseEvidence, true);

      const route = yield* Effect.raceFirst(
        Deferred.await(bAsk).pipe(Effect.as("B ask")),
        Deferred.await(insideDoor).pipe(Effect.as("inline reread"))
      );

      assert.equal(
        route,
        mismatch ? "B ask" : "inline reread",
        "reconciliation uses the embedded key for its write"
      );
      assert.ok(
        (yield* aStates)?.some((state) => state.endsWith(".reconciling"))
      );
      assert.equal(
        competing.pollUnsafe(),
        undefined,
        "A's tool has not returned"
      );
      assert.ok(!accepted.includes(toolId), "A has not accepted the tool");
      assert.equal(
        blocker.pollUnsafe(),
        undefined,
        "B's holder has not returned"
      );
      assert.deepEqual([yield* stored(A), yield* stored(B)], original);
      assert.equal(
        yield* bureau.adopt(A),
        undefined,
        "adopt can return while A is reconciling"
      );
      assert.equal(encodeSeal(yield* store.load(A)), original[0]);

      if (mismatch) {
        const nestedId = yield* Deferred.await(bAsk);
        assert.ok(
          !accepted.includes(nestedId),
          "held B has not accepted reconciliation"
        );
        assert.equal(yield* Deferred.isDone(insideDoor), false);
        yield* Deferred.succeed(releaseB, true);
        assert.equal(yield* Fiber.join(blocker), atB.description);
        yield* Deferred.await(insideDoor);
        assert.equal(
          competing.pollUnsafe(),
          undefined,
          "B's release alone does not answer A"
        );
        assert.ok(!accepted.includes(toolId));
        assert.deepEqual(answered, []);
        assert.deepEqual([yield* stored(A), yield* stored(B)], original);
      }

      yield* Deferred.succeed(releaseReread, true);
      const { content } = yield* Fiber.join(competing);
      assert.ok(Predicate.isString(content));
      assert.match(content, /^No matching regions\./u);
      assert.ok(accepted.includes(toolId));
      assert.equal(yield* Deferred.isDone(releaseB), mismatch);

      if (mismatch) {
        const nestedId = yield* Deferred.await(bAsk);
        assert.ok(accepted.includes(nestedId));
        assert.deepEqual(answered, [
          [nestedId, true],
          [toolId, true],
        ]);
      } else {
        assert.deepEqual(answered, [[toolId, true]]);
      }

      const target = mismatch ? atB : atA;
      const [run] = target.children;
      assert.ok(run);

      const completed = encodeSeal(
        target.withDispatches([
          Dispatch.make({
            ...run,
            endedAt: DateTime.makeUnsafe(T0 + 200),
            status: "completed",
          }),
        ])
      );

      assert.deepEqual(
        [yield* stored(A), yield* stored(B)],
        mismatch ? [original[0], completed] : [completed, original[1]],
        "only the selected record's own child is completed"
      );

      if (!mismatch) {
        assert.equal(
          blocker.pollUnsafe(),
          undefined,
          "B is still held when A's tool returns"
        );
        yield* Deferred.succeed(releaseB, true);
        assert.equal(yield* Fiber.join(blocker), atB.description);
        assert.equal(yield* stored(B), original[1]);
      }
    }).pipe(
      Effect.ensuring(
        Effect.forEach(
          [releaseB, releaseEvidence, releaseReread],
          (gate) => Deferred.succeed(gate, true),
          { discard: true }
        )
      ),
      Effect.provide(
        bureauLayer.pipe(
          Layer.provideMerge(Layer.succeed(Host, host)),
          Layer.provideMerge(observed),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: dir })
            )
          )
        )
      )
    );
  }).pipe(
    Effect.scoped,
    Effect.provide([NodeFileSystem.layer, TestClock.layer()])
  );

test(
  "same-key reconciliation and A's competing diff finish while B stays held",
  { timeout: 5000 },
  ({ signal }) => runPromise(reconcile(false), { signal })
);

test(
  "reconciling A's stored B ID waits on B before A can serve a competing diff",
  { timeout: 5000 },
  ({ signal }) => runPromise(reconcile(true), { signal })
);
