import assert from "node:assert/strict";
import { test } from "node:test";

import { createEffectActor, waitFor } from "@xstate/effect";
import { Deferred, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { getInitialMicrosteps, getMicrosteps } from "xstate";
import type { AnyMachineSnapshot, AnyStateMachine, EventObject } from "xstate";

import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { parseShipCommand } from "../../src/workflow/ship/command.ts";
import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import {
  HeldWorkSchema,
  WATCH_INTERVAL,
} from "../../src/workflow/ship/protocol.ts";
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
import { checkInput, coverage, observe } from "../machine-routing.ts";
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

const rest = (snapshot: AnyMachineSnapshot) =>
  snapshot.matches("live.progress.resting");

// Runtime completion events come from the actor, not the fixture's input alphabet.
const replay = (
  machine: AnyStateMachine,
  snapshot: AnyMachineSnapshot,
  event: EventObject
) => getMicrosteps(machine, snapshot, event);

test("routing: Ship follows host, command, render and recovery producers through each leaf", () =>
  runPromise(
    Effect.gen(function* shipRouting() {
      const witness = coverage(shipMachine, [
        "live.progress.restore",
        "live.progress.abandoning",
        "live.progress.aborting",
        "live.progress.answering",
        "live.progress.refusing",
      ]);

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

        return { ...fixture, actor, input, stop, trace };
      });

      const waitAt = (
        actor: Effect.Success<ReturnType<typeof begin>>["actor"],
        path: string
      ) =>
        waitFor(actor, (snapshot) =>
          snapshot.nodes.some((node) => node.path.join(".") === path)
        );

      const resting = [
        [undefined, "absent"],
        [completed(freshShip, "Done."), "complete"],
        [active, "driving.active.executing"],
        [
          awaited(freshShip, { [shipChild]: EpochMillis.make(1000) }),
          "driving.active.parkedForChildren",
        ],
        [
          ShipState.make({ ...freshShip, wokeAt: EpochMillis.make(1000) }),
          "driving.active.wokenByNotice",
        ],
        [waiting, "driving.waiting"],
        [paused(freshShip, "Paused."), "paused.clear"],
        [paused(waiting, "Paused with pending input."), "paused.pending"],
      ] as const;

      for (const [ship, leaf] of resting) {
        const sample = yield* begin(ship === undefined ? {} : { ship });
        const target = `live.progress.resting.${leaf}`;
        assert.ok(
          sample.actor
            .getSnapshot()
            .nodes.some((node) => node.path.join(".") === target)
        );
        witness.edge(
          getInitialMicrosteps(sample.machine, sample.input),
          "live.progress.restore",
          target
        );
        assert.ok(
          (yield* sample.trace.send({ type: "YIELD" })).matches("yielded")
        );
        yield* sample.stop;
      }

      const abandoned = yield* begin({ load: "hang", ship: active });

      const move = {
        requestId: request("move-before-delete"),
        type: "MOVED" as const,
      };

      const loading = yield* abandoned.trace.send(move);
      assert.ok(
        loading.matches({ live: { progress: { preemptible: "loading" } } })
      );

      const deletion = {
        requestId: request("session-delete"),
        type: "DELETED" as const,
      };

      const dropping = yield* abandoned.trace.send(deletion);
      assert.ok(dropping.matches("live.progress.dropping"));
      yield* waitFor(abandoned.actor, (snapshot) => snapshot.matches("gone"));
      assert.deepEqual(
        abandoned.replies,
        new Map([
          [move.requestId, "session deleted"],
          [deletion.requestId, "deleted"],
        ])
      );
      const deletionSteps = getMicrosteps(abandoned.machine, loading, deletion);
      witness.edge(
        deletionSteps,
        "live.progress.preemptible",
        "live.progress.abandoning"
      );
      witness.edge(
        deletionSteps,
        "live.progress.abandoning",
        "live.progress.restore"
      );
      yield* abandoned.stop;

      // Capture actual load result/error events for eventless answer/abort/refusal states.
      const finishes = [
        [
          { ship: paused(freshShip, "Already paused.") },
          { requestId: request("paused-ship-move"), type: "MOVED" as const },
          "answering",
          "done",
        ],
        [
          { load: "defect" as const, ship: active },
          { requestId: request("defective-move"), type: "MOVED" as const },
          "aborting",
          "defect",
        ],
        [
          {},
          command("pause", "pause-without-ship"),
          "refusing",
          "No active Directorate ship to pause.",
        ],
      ] as const;

      for (const [scenario, event, transient, reply] of finishes) {
        const sample = yield* begin(scenario);
        const pending = yield* sample.trace.send(event);
        assert.ok(
          pending.matches({ live: { progress: { preemptible: "loading" } } })
        );
        yield* waitFor(sample.actor, rest);
        assert.equal(sample.replies.get(event.requestId), reply);

        const completion = sample.trace
          .transitions()
          .find(
            (step) =>
              step.eventType === "xstate.done.actor" ||
              step.eventType === "xstate.error.actor"
          );

        assert.ok(completion);
        const steps = replay(sample.machine, pending, completion.event);
        witness.edge(
          steps,
          "live.progress.preemptible.loading",
          `live.progress.${transient}`
        );
        witness.edge(
          steps,
          `live.progress.${transient}`,
          "live.progress.restore"
        );
        yield* sample.stop;
      }

      // The command, before any ship exists, writes a real-shaped submission outcome.
      const start = yield* begin();
      const kickoff = command("--scope local", "kickoff");
      yield* start.trace.send(kickoff);
      yield* waitFor(start.actor, (snapshot) =>
        snapshot.matches("live.progress.resting.driving.waiting")
      );
      assert.equal(start.replies.get(kickoff.requestId), "submitted");
      assert.equal(start.writes[0]?.inbox?.id, marker);
      yield* start.stop;

      const inquiry = yield* begin({ ship: waiting });
      const pause = command("pause", "pause-while-queued");
      yield* inquiry.trace.send(pause);
      yield* waitFor(inquiry.actor, rest);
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
      yield* waitFor(attached.actor, rest);
      assert.equal(attached.replies.get(seal.requestId), "linked");
      assert.deepEqual(attached.writes[0]?.chain, [sealId]);
      yield* attached.stop;

      const repair = yield* begin({ attaching: true, ship: active });

      const repairing = yield* waitAt(
        repair.actor,
        "live.progress.preemptible.repairing"
      );

      const removeDuringRepair = {
        requestId: request("delete-during-repair"),
        type: "DELETED" as const,
      };

      assert.ok(
        (yield* repair.trace.send(removeDuringRepair)).matches(
          "live.progress.dropping"
        )
      );
      yield* waitFor(repair.actor, (snapshot) => snapshot.matches("gone"));
      assert.equal(repair.replies.get(removeDuringRepair.requestId), "deleted");
      witness.edge(
        getMicrosteps(repair.machine, repairing, removeDuringRepair),
        "live.progress.preemptible",
        "live.progress.abandoning"
      );
      yield* repair.stop;

      const checkpoint = yield* begin({ ship: withPlan });
      const delivered = settles(marker, "checkpoint");
      yield* checkpoint.trace.send(delivered);
      yield* waitFor(checkpoint.actor, rest);
      assert.equal(checkpoint.writes[0]?.inbox?.deliveredAt, delivered.at);
      assert.equal(checkpoint.replies.get(delivered.requestId), "committed");
      yield* checkpoint.stop;

      const classification = yield* begin({ ship: active });
      const foreignInput = settles(foreign, "unknown-promotion");
      yield* classification.trace.send(foreignInput);
      yield* waitFor(classification.actor, rest);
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
      yield* waitFor(attribution.actor, rest);
      assert.equal(attribution.writes[0]?.status, "paused");
      assert.equal(attribution.replies.get(terminal.requestId), "committed");
      yield* attribution.stop;

      const prior = admitting(
        ShipState.make({ ...withPlan, boot: BootIdSchema.make("prior-writer") })
      );

      const recovery = yield* begin({ ship: prior });
      const due = yield* recovery.trace.send({ type: "RECONCILE" });
      assert.ok(
        due.matches({ live: { progress: { preemptible: "loading" } } })
      );
      yield* waitFor(recovery.actor, rest);
      assert.deepEqual(
        recovery.writes,
        [],
        "proven admission blocked by an active child must not be resubmitted"
      );
      yield* recovery.stop;

      const rendering = yield* begin({ load: "hang", ship: prior });
      const held = command("pause", "reading-while-rendering");
      const loadingCommand = yield* rendering.trace.send(held);

      const heldWork = yield* Schema.decodeEffect(
        Schema.toType(HeldWorkSchema)
      )(loadingCommand.context.work);

      assert.ok(HeldWorkSchema.isAnyOf(["Held"])(heldWork));
      assert.equal(heldWork.job.requestId, held.requestId);

      const render = {
        entries: [
          { id: origin, userTurn: true },
          { id: marker, userTurn: true },
        ],
        requestId: request("stale-plan-render"),
        type: "RENDER_PLAN" as const,
      };

      const checking = yield* rendering.trace.send(render);
      assert.ok(
        checking.matches({
          live: { context: "checking", progress: { preemptible: "loading" } },
        })
      );
      yield* waitFor(rendering.actor, (snapshot) =>
        snapshot.matches("live.context.idle")
      );
      assert.deepEqual(rendering.renders.get(render.requestId), {
        id: marker,
        text: prior.plan?.text,
      });
      assert.ok(
        rendering.actor
          .getSnapshot()
          .matches({ live: { progress: { preemptible: "loading" } } })
      );
      yield* rendering.stop;

      const alreadyRendered = yield* begin({ ship: planRendered(withPlan) });
      yield* alreadyRendered.trace.send(render);
      yield* waitFor(alreadyRendered.actor, (snapshot) =>
        snapshot.matches("live.context.idle")
      );
      assert.equal(alreadyRendered.renders.get(render.requestId)?.id, marker);
      assert.deepEqual(alreadyRendered.writes, []);
      yield* alreadyRendered.stop;

      const commit = yield* Deferred.make<true>();

      const writing = yield* begin({
        ship: active,
        writeGate: Deferred.await(commit),
      });

      const pauseActive = command("pause", "committing-pause");
      yield* writing.trace.send(pauseActive);

      const committing = yield* waitAt(
        writing.actor,
        "live.progress.committing"
      );

      const checked = yield* Schema.decodeEffect(Schema.toType(HeldWorkSchema))(
        committing.context.work
      );

      assert.ok(HeldWorkSchema.isAnyOf(["CheckedCommand"])(checked));
      assert.equal(checked.job.requestId, pauseActive.requestId);
      assert.equal(checked.fromAgent, false);
      assert.ok(
        (yield* writing.trace.send({
          requestId: pauseActive.requestId,
          type: "cancel",
        })).matches("live.progress.committing"),
        "Ship cancel must not exit committing before the write completes"
      );

      const enqueued = request("enqueue-during-commit");
      const idle = request("idle-during-commit");

      const busy = yield* writing.trace.send({
        id: foreign,
        kind: "user",
        requestId: enqueued,
        type: "ENQUEUED",
      });

      assert.equal(busy.context.inbox.length, 1);
      yield* writing.trace.send({
        requestId: idle,
        seen: { [shipChild]: EpochMillis.make(1000) },
        type: "IDLE",
      });
      assert.equal(writing.writes.length, 0);
      yield* Deferred.succeed(commit, true);
      yield* waitFor(writing.actor, rest);
      assert.deepEqual(
        [...writing.replies],
        [
          [pauseActive.requestId, "committed"],
          [enqueued, "done"],
          [idle, "done"],
        ]
      );
      assert.equal(writing.writes[0]?.status, "paused");
      yield* TestClock.adjust(WATCH_INTERVAL);
      assert.ok(writing.actor.getSnapshot().matches("live.watch.armed"));
      yield* writing.stop;

      const finish = yield* Deferred.make<true>();

      const deleting = yield* begin({
        ship: active,
        writeGate: Deferred.await(finish),
      });

      const lastWrite = command("pause", "write-before-deletion");

      const afterWrite = {
        requestId: request("delete-after-write"),
        type: "DELETED" as const,
      };

      yield* deleting.trace.send(lastWrite);
      yield* waitAt(deleting.actor, "live.progress.committing");
      assert.ok(
        (yield* deleting.trace.send(afterWrite)).matches(
          "live.progress.committing"
        )
      );
      assert.equal(deleting.replies.size, 0);
      yield* Deferred.succeed(finish, true);
      yield* waitFor(deleting.actor, (snapshot) => snapshot.matches("gone"));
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
