import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, waitFor } from "@xstate/effect";
import { Arbitrary, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { MessageIdSchema } from "../../src/platform/host-id.ts";
import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { parseShipCommand } from "../../src/workflow/ship/command.ts";
import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import { handover } from "../../src/workflow/ship/machine/selectors.ts";
import { ids } from "../arbitraries.ts";
import { runPromise } from "../logs.ts";
import {
  checkInput,
  coverage,
  observe,
  waitUntilQuiet,
} from "../machine-routing.ts";
import {
  active,
  marker,
  setupShip,
  shipChild,
  shipInput,
  waiting,
} from "./ship-fixture.ts";

const Signal = Schema.Literals(["idle", "unrelated-input"]);

const Final = Schema.Literals([
  "pause",
  "failed-turn",
  "cancel-queued",
  "delete",
  "yield",
]);

const schedule = Arbitrary.all({
  final: Arbitrary.schema(Final),
  nonce: ids.request,
  signals: Arbitrary.array(Arbitrary.schema(Signal), {
    maxLength: 4,
    minLength: 1,
  }),
});

test("routing: generated Ship schedules settle correlated host items and choose distinct terminal producers", () =>
  runPromise(
    Effect.gen(function* generatedShip() {
      const scripts = yield* Arbitrary.sampleEffect(schedule, {
        count: 32,
        seed: "routing:ship-schedules",
        size: 6,
      });

      const words = new Set<string>();
      const endings = new Set<typeof Final.Type>();

      const run = Effect.fnUntraced(function* run(
        { final, nonce, signals }: (typeof scripts)[number],
        trial: number
      ) {
        const stored = final === "cancel-queued" ? waiting : active;
        const { machine, replies, writes } = setupShip({ ship: stored });
        const input = shipInput(stored);
        const witness = coverage(shipMachine);
        checkInput(shipMachine, input);
        const actor = yield* createEffectActor(machine, { input });
        const trace = observe(actor, witness);
        yield* Effect.addFinalizer(() => Effect.sync(trace.close));
        const rest = waitUntilQuiet(actor);

        const id = (step: string, index: number) =>
          RequestIdSchema.make(
            `sample-ship:${trial}:${nonce}:${step}:${index}`
          );

        for (const [index, signal] of signals.entries()) {
          if (signal === "idle") {
            const requestId = id("idle", index);
            yield* trace.send({
              requestId,
              seen: { [shipChild]: EpochMillis.make(1000) },
              type: "IDLE",
            });
            yield* rest;
            assert.equal(replies.get(requestId), "committed");
          } else {
            const item = MessageIdSchema.make(
              `msg_generated_${trial}_${index}`
            );

            const queued = id("enqueue", index);
            yield* trace.send({
              id: item,
              kind: "other",
              requestId: queued,
              type: "ENQUEUED",
            });
            yield* rest;
            assert.equal(replies.get(queued), "done");
            const delivered = id("settle", index);
            yield* trace.send({
              at: EpochMillis.make(2000),
              delivered: true,
              id: item,
              requestId: delivered,
              type: "SETTLED",
            });
            yield* rest;
            assert.equal(replies.get(delivered), "done");
            assert.equal(
              handover(actor.getSnapshot()).payload.kinds[item],
              undefined,
              "settlement consumes the matching enqueue"
            );
          }
        }

        const requestId = id("end", signals.length);
        const before = writes.length;

        switch (final) {
          case "delete": {
            yield* trace.send({ requestId, type: "DELETED" });
            yield* waitFor(actor, (s) => s.status === "done");
            assert.equal(replies.get(requestId), "deleted");
            assert.equal(writes.length, before);
            break;
          }

          case "yield": {
            assert.equal((yield* trace.send({ type: "YIELD" })).status, "done");
            assert.equal(writes.length, before);
            break;
          }

          case "cancel-queued":
          case "failed-turn":
          case "pause": {
            if (final === "cancel-queued") {
              yield* trace.send({
                at: EpochMillis.make(2000),
                delivered: false,
                id: marker,
                requestId,
                type: "SETTLED",
              });
            } else if (final === "failed-turn") {
              yield* trace.send({
                at: EpochMillis.make(2000),
                reason: "host failed the delivered turn",
                requestId,
                type: "TERMINAL",
              });
            } else {
              yield* trace.send({
                attachments: false,
                command: parseShipCommand("pause"),
                requestId,
                type: "COMMAND",
              });
            }

            yield* rest;
            assert.equal(replies.get(requestId), "committed");
            assert.equal(writes.length, before + 1);
            assert.equal(writes.at(-1)?.status, "paused");
            assert.equal((yield* trace.send({ type: "YIELD" })).status, "done");
            break;
          }

          default: {
            assert.fail(`unrecognized Ship producer: ${final satisfies never}`);
          }
        }

        trace.assertNoRejections();
        witness.assertSchemas();
        const declared = shipMachine.schemas?.events ?? {};
        words.add(
          trace
            .transitions()
            .map(({ event }) => event.type)
            .filter((tag) => Object.hasOwn(declared, tag))
            .join(",")
        );
        endings.add(final);
      });

      for (const [trial, script] of scripts.entries()) {
        yield* run(script, trial).pipe(Effect.scoped);
      }

      assert.equal(scripts.length, 32);
      assert.deepEqual([...endings].toSorted(), [...Final.literals].toSorted());
      assert.ok(
        words.size >= 15,
        "generated scenarios must drive distinct external event words"
      );
    }).pipe(Effect.provide(TestClock.layer()))
  ));
