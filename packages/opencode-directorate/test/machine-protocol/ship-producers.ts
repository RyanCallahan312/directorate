import assert from "node:assert/strict";
import { test } from "node:test";

import { Location } from "@opencode/schema/location";
import { createEffectActor, waitFor } from "@xstate/effect";
import { Deferred, Effect, Exit, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import { Host } from "../../src/platform/host.ts";
import { hostLocationKey } from "../../src/platform/platform.ts";
import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { parseShipCommand } from "../../src/workflow/ship/command.ts";
import { ShipReplies } from "../../src/workflow/ship/desk.ts";
import { load } from "../../src/workflow/ship/effect/load.ts";
import { recovery } from "../../src/workflow/ship/effect/recovery.ts";
import { renderCommitted } from "../../src/workflow/ship/effect/render-committed.ts";
import { repaired } from "../../src/workflow/ship/effect/repaired.ts";
import { isUnproven } from "../../src/workflow/ship/handoff.ts";
import { CommandTrigger, JobSchema } from "../../src/workflow/ship/job.ts";
import { shipCapabilities } from "../../src/workflow/ship/logic.ts";
import { InvokeOutputs } from "../../src/workflow/ship/protocol.ts";
import {
  planRendered,
  ShipState,
  toStored,
} from "../../src/workflow/ship/state.ts";
import { repo, SessionNotFound } from "../harness.ts";
import {
  expectFailure,
  protocolContext,
  protocolTrace,
  runProtocol,
} from "../machine-protocol.ts";
import {
  marker,
  sealId,
  shipSession,
  waiting,
  withPlan,
} from "../machine-routing/ship-fixture.ts";

test("Ship producers decode correlated reads, nested absence and renders without a write", (t) =>
  runProtocol(
    t,
    Effect.gen(function* shipProducers() {
      const location = yield* Schema.decodeEffect(Location.Ref)({
        directory: repo(),
      });

      const rendered = planRendered(
        ShipState.make({ ...withPlan, location: hostLocationKey(location) })
      );

      const requestId = RequestIdSchema.make("producer-command");
      const renderId = RequestIdSchema.make("producer-render");

      const job = JobSchema.make({
        inquired: false,
        kind: "command",
        label: "pause",
        requestId,
        trigger: CommandTrigger.make({
          attachments: false,
          command: parseShipCommand("pause"),
        }),
      });

      const input = { job, sessionID: shipSession };
      const missing = SessionNotFound.make({ sessionID: shipSession });
      let historyFails = false;
      const writes: string[] = [];

      const host = Host.of(
        // SAFETY: these four invokes use only the supplied Host operations.
        Object.assign(Object.create(null) as Host["Service"], {
          location,
          session: {
            context: () =>
              historyFails ? Effect.fail(missing) : Effect.succeed([]),
            get: () => Effect.succeed({ agent: "build", location, time: {} }),
          },
          storage: {
            get: () => Effect.succeed(toStored(rendered)),
            set: (key: string) =>
              Effect.sync(() => {
                writes.push(key);
              }),
          },
        })
      );

      const context = yield* protocolContext(host, protocolTrace());
      const platform = Layer.succeedContext(context);

      const providers = shipCapabilities.pipe(
        Layer.provide(reviewLayer.pipe(Layer.provideMerge(platform)))
      );

      yield* Effect.gen(function* checkProducedValues() {
        const replies = yield* ShipReplies;
        yield* TestClock.setTime(12_345);

        const reader = yield* createEffectActor(load, { input });

        const loaded = yield* waitFor(
          reader,
          ({ status }) => status === "done"
        );

        const read = yield* Schema.decodeUnknownEffect(
          Schema.toType(InvokeOutputs.load)
        )(loaded.output);

        assert.ok(Option.isSome(read));
        assert.equal(read.value.now, 12_345);
        assert.equal(read.value.owned, true);
        assert.equal(read.value.ship?.id, rendered.id);
        assert.deepEqual(read.value.session, {
          elsewhere: false,
          fromAgent: false,
        });
        assert.equal(read.value.attaching, undefined);

        const readProof = Schema.decodeUnknownEffect(
          Schema.toType(InvokeOutputs.recovery)
        );

        const commandReply = yield* replies.commands.open(requestId);

        for (const failed of [false, true]) {
          historyFails = failed;

          const actor = yield* createEffectActor(recovery, {
            input: { ...input, ship: waiting },
          });

          const done = yield* waitFor(actor, ({ status }) => status === "done");
          const result = yield* readProof(done.output);
          assert.equal(result.input.job.requestId, requestId);
          assert.equal(result.input.ship.inbox?.id, marker);

          if (failed) {
            assert.ok(Option.isNone(result.value));
            assert.deepEqual(
              expectFailure(
                yield* Deferred.await(commandReply),
                Schema.is(SessionNotFound)
              ),
              missing
            );
          } else {
            assert.ok(Option.isSome(result.value));
            assert.ok(isUnproven(result.value.value.proof));
            assert.equal(result.value.value.written, undefined);
            assert.equal(yield* Deferred.isDone(commandReply), false);
          }
        }

        const repair = yield* createEffectActor(repaired, {
          input: { ...input, seal: sealId },
        });

        const repairedOutput = yield* waitFor(
          repair,
          ({ status }) => status === "done"
        );

        const repairResult = yield* Schema.decodeUnknownEffect(
          Schema.toType(InvokeOutputs.repaired)
        )(repairedOutput.output);

        assert.equal(repairResult.input.job.requestId, requestId);
        assert.ok(Option.isSome(repairResult.value));
        assert.ok(Option.isNone(repairResult.value.value));

        const reply = yield* replies.renders.open(renderId);

        const renderer = yield* createEffectActor(renderCommitted, {
          input: {
            base: rendered,
            render: false,
            requestId: renderId,
            sessionID: shipSession,
            text: rendered.plan?.text,
          },
        });

        const renderedOutput = yield* waitFor(
          renderer,
          ({ status }) => status === "done"
        );

        const write = yield* Schema.decodeUnknownEffect(
          Schema.toType(InvokeOutputs.renderCommitted)
        )(renderedOutput.output);

        assert.ok(Option.isNone(write));
        assert.deepEqual(
          yield* Deferred.await(reply),
          Exit.succeed(Option.some({ id: marker, text: rendered.plan?.text }))
        );
        assert.deepEqual(writes, []);
      }).pipe(Effect.provide(providers));
    })
  ));
