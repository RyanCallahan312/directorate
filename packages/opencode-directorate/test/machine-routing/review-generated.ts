import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, createEffectLogic } from "@xstate/effect";
import { Arbitrary, DateTime, Effect, Queue, Schema } from "effect";
import { TestClock } from "effect/testing";

import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { StoreVersion } from "../../src/records/records.ts";
import { reviewMachine } from "../../src/workflow/review/machine/machine.ts";
import { writerReaders } from "../../src/workflow/review/machine/selectors.ts";
import {
  ClosingInputSchema,
  FilingInputSchema,
  IdInputSchema,
  LineAnswerSchema,
  RequestInputSchema,
  SealInputSchema,
  SettingsOutputSchema,
  TransactedSchema,
} from "../../src/workflow/review/protocol.ts";
import { ids } from "../arbitraries.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise } from "../logs.ts";
import {
  checkInput,
  coverage,
  observe,
  waitUntilQuiet,
} from "../machine-routing.ts";

const Step = Schema.Literals([
  "settings",
  "origin",
  "store",
  "abandon",
  "transact",
]);

const schedule = Arbitrary.all({
  nonce: ids.request,
  steps: Arbitrary.array(Arbitrary.schema(Step), {
    maxLength: 5,
    minLength: 2,
  }),
});

test("routing: generated Review schedules interleave settings, origins and offered door work", () =>
  runPromise(
    Effect.gen(function* generatedReview() {
      const scripts = yield* Arbitrary.sampleEffect(schedule, {
        count: 32,
        seed: "routing:review-schedules",
        size: 6,
      });

      const words = new Set<string>();
      const choices = new Set<typeof Step.Type>();
      const parent = SessionIdSchema.make("ses_generated_review");

      const at = EpochMillis.make(1_800_000_000_000);

      const seal = bareSeal({
        createdAt: DateTime.makeUnsafe(at),
        deadline: DateTime.makeUnsafe(at + 600_000),
        ownerSession: parent,
      });

      const input = {
        at,
        capture: undefined,
        id: seal.id,
        seal,
        version: StoreVersion.make({ commit: null, ledger: null, seal: null }),
      };

      const unchanged = TransactedSchema.make({
        at,
        seal: undefined,
        version: undefined,
      });

      const run = Effect.fnUntraced(function* run(
        { nonce, steps }: (typeof scripts)[number],
        trial: number
      ) {
        const witness = coverage(reviewMachine);
        const lines = yield* Queue.unbounded<typeof LineAnswerSchema.Type>();
        const replies = yield* Queue.unbounded<typeof RequestIdSchema.Type>();
        const restores = yield* Queue.unbounded<typeof seal.id>();
        const unexpected: string[] = [];

        const reply = (id: typeof RequestIdSchema.Type) =>
          Queue.offer(replies, id).pipe(Effect.as(unchanged));

        const unreachable = (name: string) =>
          Effect.sync(() => {
            unexpected.push(name);

            return assert.fail(`generated Review unexpectedly invoked ${name}`);
          });

        const machine = reviewMachine.provide({
          actions: {
            line: (answer) =>
              Queue.offer(lines, LineAnswerSchema.make(answer)).pipe(
                Effect.asVoid
              ),
            trip: () => Effect.void,
          },
          actors: {
            finish: createEffectLogic({
              effect: unreachable("finish"),
              schemas: { input: ClosingInputSchema },
            }),
            file: createEffectLogic({
              effect: ({ input: request }) => {
                assert.equal(request.id, seal.id);

                return reply(request.filing.requestId);
              },
              schemas: { input: FilingInputSchema, output: TransactedSchema },
            }),
            restore: createEffectLogic({
              effect: ({ input: request }) => {
                assert.equal(request.id, seal.id);

                return Queue.offer(restores, request.id).pipe(
                  Effect.as(unchanged)
                );
              },
              schemas: { input: IdInputSchema, output: TransactedSchema },
            }),
            settings: createEffectLogic({
              effect: Effect.succeed(
                SettingsOutputSchema.make({
                  frozen: true,
                  line: "generated line",
                })
              ),
              schemas: { input: SealInputSchema, output: SettingsOutputSchema },
            }),
            transact: createEffectLogic({
              effect: ({ input: request }) => {
                assert.equal(request.id, seal.id);

                return reply(request.requestId);
              },
              schemas: { input: RequestInputSchema, output: TransactedSchema },
            }),
          },
        });

        checkInput(reviewMachine, input);

        const writer = yield* createEffectActor(machine, { input });

        const trace = observe(writer, witness);
        yield* Effect.addFinalizer(() => Effect.sync(trace.close));

        for (const [index, step] of steps.entries()) {
          const id = `sample-review:${trial}:${nonce}:${index}`;
          const requestId = RequestIdSchema.make(id);
          choices.add(step);

          if (step === "settings") {
            yield* trace.send({ requestId, type: "GET_SETTINGS_LINE" });
            assert.deepEqual(
              yield* Queue.take(lines),
              LineAnswerSchema.make({
                line: "generated line",
                requestIds: [requestId],
                served: true,
              })
            );
          } else if (step === "origin") {
            const origin = CallIdSchema.make(id);
            yield* trace.send({ call: origin, parent, type: "LAUNCH" });

            const taken = yield* trace.send({
              call: origin,
              requestId,
              type: "TAKE_ORIGIN",
            });

            assert.deepEqual(taken.context.launches, []);
            assert.equal(taken.context.taken.at(-1), requestId);
          } else {
            // The independent schedule is a sequence of completed commands, so Pump offers only at idle.
            assert.equal(writer.getSnapshot().hasTag("busy"), false);

            if (step === "store") {
              yield* trace.send({ type: "STORE_CHANGED" });
              assert.equal(yield* Queue.take(restores), seal.id);
            } else {
              const accepted =
                step === "abandon"
                  ? yield* trace.send({
                      abandonedBy: parent,
                      requestId,
                      type: "ABANDON",
                    })
                  : yield* trace.send({ requestId, type: "TRANSACT" });

              assert.deepEqual(
                yield* writerReaders.receipt(Effect.succeed(accepted)),
                { accepted: requestId, busy: true }
              );
              assert.equal(yield* Queue.take(replies), requestId);
            }

            yield* waitUntilQuiet(writer);
          }
        }

        assert.ok(writer.getSnapshot().matches("open"));
        assert.deepEqual(unexpected, []);
        trace.assertNoRejections();
        assert.deepEqual(
          trace
            .transitions()
            .filter(({ event }) => event.type === "xstate.error.actor"),
          [],
          "no Review invoke should take its error edge"
        );
        witness.assertSchemas();
        words.add(steps.join(","));
      });

      yield* TestClock.setTime(at);

      for (const [trial, script] of scripts.entries()) {
        yield* run(script, trial).pipe(Effect.scoped);
      }

      assert.equal(scripts.length, 32);
      assert.deepEqual([...choices].toSorted(), [...Step.literals].toSorted());
      assert.ok(
        words.size >= 20,
        "generated scenarios must vary the producer choices, not just the IDs"
      );
    }).pipe(Effect.provide(TestClock.layer()))
  ));
