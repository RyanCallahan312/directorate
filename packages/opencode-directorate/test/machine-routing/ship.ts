import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, waitFor } from "@xstate/effect";
import { Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";

import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { parseShipCommand } from "../../src/workflow/ship/command.ts";
import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import {
  committedShip,
  heldJobOf,
  isBusy,
} from "../../src/workflow/ship/machine/selectors.ts";
import { BootIdSchema } from "../../src/workflow/ship/run.ts";
import {
  admitting,
  awaited,
  completed,
  paused,
  planRendered,
  ShipState,
} from "../../src/workflow/ship/state.ts";
import { runPromise } from "../logs.ts";
import {
  checkInput,
  coverage,
  observe,
  waitUntilQuiet,
} from "../machine-routing.ts";
import {
  active,
  foreign,
  freshShip,
  marker,
  origin,
  sealId,
  setupShip,
  shipChild,
  shipInput,
  waiting,
  withPlan,
} from "./ship-fixture.ts";

const request = RequestIdSchema.make;

const command = (raw: string, name: string) => ({
  attachments: false,
  command: parseShipCommand(raw),
  requestId: request(name),
  type: "COMMAND" as const,
});

const settles = (id: typeof marker, name: string) => ({
  at: EpochMillis.make(2000),
  delivered: true,
  id,
  requestId: request(name),
  type: "SETTLED" as const,
});

test("routing: Ship answers host, command, render and recovery producers", () =>
  runPromise(
    Effect.gen(function* shipRouting() {
      const witness = coverage(shipMachine);

      const begin = Effect.fnUntraced(function* begin(
        scenario: Parameters<typeof setupShip>[0] = {}
      ) {
        const fixture = setupShip(scenario);
        const input = shipInput(scenario.ship, scenario.attaching);
        checkInput(shipMachine, input);
        const actor = yield* createEffectActor(fixture.machine, { input });
        const trace = observe(actor, witness);
        yield* Effect.addFinalizer(() => Effect.sync(trace.close));

        const stop = Effect.sync(() => {
          trace.assertNoRejections();
          actor.stop();
        });

        return { ...fixture, actor, stop, trace };
      });

      const resting = [
        undefined,
        completed(freshShip, "Done."),
        active,
        awaited(freshShip, { [shipChild]: EpochMillis.make(1000) }),
        ShipState.make({ ...freshShip, wokeAt: EpochMillis.make(1000) }),
        waiting,
        paused(freshShip, "Paused."),
        paused(waiting, "Paused with pending input."),
      ];

      for (const ship of resting) {
        const sample = yield* begin(ship === undefined ? {} : { ship });
        assert.equal(committedShip(sample.actor.getSnapshot()), ship);
        assert.equal(
          (yield* sample.trace.send({ type: "YIELD" })).status,
          "done"
        );
        assert.deepEqual(sample.writes, []);
        yield* sample.stop;
      }

      const abandoned = yield* begin({ load: "hang", ship: active });

      const move = {
        requestId: request("move-before-delete"),
        type: "MOVED" as const,
      };

      const loading = yield* abandoned.trace.send(move);
      assert.equal(heldJobOf(loading)?.requestId, move.requestId);

      const deletion = {
        requestId: request("session-delete"),
        type: "DELETED" as const,
      };

      yield* abandoned.trace.send(deletion);
      yield* waitFor(abandoned.actor, (snapshot) => snapshot.status === "done");
      assert.deepEqual(
        abandoned.replies,
        new Map([
          [move.requestId, "session deleted"],
          [deletion.requestId, "deleted"],
        ])
      );
      yield* abandoned.stop;

      const finishes = [
        [
          { ship: paused(freshShip, "Already paused.") },
          { requestId: request("paused-ship-move"), type: "MOVED" as const },
          "done",
        ],
        [
          { load: "defect" as const, ship: active },
          { requestId: request("defective-move"), type: "MOVED" as const },
          "defect",
        ],
        [
          {},
          command("pause", "pause-without-ship"),
          "No active Directorate ship to pause.",
        ],
      ] as const;

      for (const [scenario, event, reply] of finishes) {
        const sample = yield* begin(scenario);
        yield* sample.trace.send(event);
        yield* waitUntilQuiet(sample.actor);
        assert.equal(sample.replies.get(event.requestId), reply);
        yield* sample.stop;
      }

      // The command, before any ship exists, writes a real-shaped submission outcome.
      const start = yield* begin();
      const kickoff = command("--scope local", "kickoff");
      yield* start.trace.send(kickoff);
      yield* waitUntilQuiet(start.actor);
      assert.equal(start.replies.get(kickoff.requestId), "submitted");
      assert.equal(start.writes[0]?.inbox?.id, marker);
      assert.equal(committedShip(start.actor.getSnapshot())?.inbox?.id, marker);
      yield* start.stop;

      const inquiry = yield* begin({ ship: waiting });
      const pause = command("pause", "pause-while-queued");
      yield* inquiry.trace.send(pause);
      yield* waitUntilQuiet(inquiry.actor);
      assert.match(
        inquiry.replies.get(pause.requestId) ?? "",
        /cancel.*queued/iu
      );
      assert.deepEqual(inquiry.writes, []);
      yield* inquiry.stop;

      const attached = yield* begin({ ship: freshShip });

      const seal = {
        recheckOf: undefined,
        requestId: request("new-seal"),
        scope: undefined,
        seal: sealId,
        ship: freshShip.id,
        type: "SEALED" as const,
      };

      yield* attached.trace.send(seal);
      yield* waitUntilQuiet(attached.actor);
      assert.equal(attached.replies.get(seal.requestId), "linked");
      assert.deepEqual(attached.writes[0]?.chain, [sealId]);
      yield* attached.stop;

      const repairing = yield* Deferred.make<undefined>();

      const repair = yield* begin({
        attaching: true,
        onRepair: Deferred.succeed(repairing, undefined).pipe(Effect.asVoid),
        ship: active,
      });

      yield* Deferred.await(repairing);

      const removeDuringRepair = {
        requestId: request("delete-during-repair"),
        type: "DELETED" as const,
      };

      yield* repair.trace.send(removeDuringRepair);
      yield* waitFor(repair.actor, (snapshot) => snapshot.status === "done");
      assert.equal(repair.replies.get(removeDuringRepair.requestId), "deleted");
      yield* repair.stop;

      const checkpoint = yield* begin({ ship: withPlan });
      const delivered = settles(marker, "checkpoint");
      yield* checkpoint.trace.send(delivered);
      yield* waitUntilQuiet(checkpoint.actor);
      assert.equal(checkpoint.writes[0]?.inbox?.deliveredAt, delivered.at);
      assert.equal(checkpoint.replies.get(delivered.requestId), "committed");
      yield* checkpoint.stop;

      const classification = yield* begin({ ship: active });
      const foreignInput = settles(foreign, "unknown-promotion");
      yield* classification.trace.send(foreignInput);
      yield* waitUntilQuiet(classification.actor);
      assert.equal(classification.writes[0]?.status, "paused");
      assert.equal(
        classification.replies.get(foreignInput.requestId),
        "committed"
      );
      yield* classification.stop;

      const attribution = yield* begin({ ship: active });

      const terminal = {
        at: EpochMillis.make(2000),
        reason: undefined,
        requestId: request("settled-turn"),
        type: "TERMINAL" as const,
      };

      yield* attribution.trace.send(terminal);
      yield* waitUntilQuiet(attribution.actor);
      assert.equal(attribution.writes[0]?.status, "paused");
      assert.equal(attribution.replies.get(terminal.requestId), "committed");
      yield* attribution.stop;

      const prior = admitting(
        ShipState.make({ ...withPlan, boot: BootIdSchema.make("prior-writer") })
      );

      const recovery = yield* begin({ ship: prior });
      const due = yield* recovery.trace.send({ type: "RECONCILE" });
      assert.ok(isBusy(due), "the reconciliation must be admitted");
      yield* waitUntilQuiet(recovery.actor);
      assert.deepEqual(
        recovery.writes,
        [],
        "proven admission blocked by an active child must not be resubmitted"
      );
      yield* recovery.stop;

      const rendering = yield* begin({ load: "hang", ship: prior });
      const held = command("pause", "reading-while-rendering");
      const loadingCommand = yield* rendering.trace.send(held);

      assert.equal(heldJobOf(loadingCommand)?.requestId, held.requestId);

      const render = {
        entries: [
          { id: origin, userTurn: true },
          { id: marker, userTurn: true },
        ],
        requestId: request("stale-plan-render"),
        type: "RENDER_PLAN" as const,
      };

      yield* rendering.trace.send(render);
      yield* waitFor(rendering.actor, () =>
        rendering.renders.has(render.requestId)
      );
      assert.deepEqual(rendering.renders.get(render.requestId), {
        id: marker,
        text: prior.plan?.text,
      });
      assert.equal(rendering.replies.has(held.requestId), false);
      yield* rendering.stop;

      const alreadyRendered = yield* begin({ ship: planRendered(withPlan) });
      yield* alreadyRendered.trace.send(render);
      yield* waitFor(alreadyRendered.actor, () =>
        alreadyRendered.renders.has(render.requestId)
      );
      assert.equal(alreadyRendered.renders.get(render.requestId)?.id, marker);
      assert.deepEqual(alreadyRendered.writes, []);
      yield* alreadyRendered.stop;

      const commit = yield* Deferred.make<true>();
      const startedWrite = yield* Deferred.make<undefined>();

      const writing = yield* begin({
        onWrite: Deferred.succeed(startedWrite, undefined).pipe(Effect.asVoid),
        ship: active,
        writeGate: Deferred.await(commit),
      });

      const pauseActive = command("pause", "committing-pause");
      yield* writing.trace.send(pauseActive);

      yield* Deferred.await(startedWrite);
      assert.ok(
        isBusy(
          yield* writing.trace.send({
            requestId: pauseActive.requestId,
            type: "cancel",
          })
        ),
        "Ship cancel must not exit committing before the write completes"
      );

      const enqueued = request("enqueue-during-commit");
      const idle = request("idle-during-commit");

      yield* writing.trace.send({
        id: foreign,
        kind: "user",
        requestId: enqueued,
        type: "ENQUEUED",
      });

      yield* writing.trace.send({
        requestId: idle,
        seen: { [shipChild]: EpochMillis.make(1000) },
        type: "IDLE",
      });
      assert.equal(writing.writes.length, 0);
      yield* Deferred.succeed(commit, true);
      yield* waitUntilQuiet(writing.actor);
      assert.deepEqual(
        [...writing.replies],
        [
          [pauseActive.requestId, "committed"],
          [enqueued, "done"],
          [idle, "done"],
        ]
      );
      assert.equal(writing.writes[0]?.status, "paused");
      yield* writing.stop;

      const finish = yield* Deferred.make<true>();
      const startedLastWrite = yield* Deferred.make<undefined>();

      const deleting = yield* begin({
        onWrite: Deferred.succeed(startedLastWrite, undefined).pipe(
          Effect.asVoid
        ),
        ship: active,
        writeGate: Deferred.await(finish),
      });

      const lastWrite = command("pause", "write-before-deletion");

      const afterWrite = {
        requestId: request("delete-after-write"),
        type: "DELETED" as const,
      };

      yield* deleting.trace.send(lastWrite);
      yield* Deferred.await(startedLastWrite);
      assert.ok(isBusy(yield* deleting.trace.send(afterWrite)));
      assert.equal(deleting.replies.size, 0);
      yield* Deferred.succeed(finish, true);
      yield* waitFor(deleting.actor, (snapshot) => snapshot.status === "done");
      assert.deepEqual(
        [...deleting.replies],
        [
          [lastWrite.requestId, "committed"],
          [afterWrite.requestId, "deleted"],
        ]
      );
      assert.equal(deleting.writes.length, 1);
      yield* deleting.stop;

      witness.assertComplete();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
