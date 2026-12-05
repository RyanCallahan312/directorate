import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Arbitrary, Deferred, Effect, Queue } from "effect";
import { TestClock } from "effect/testing";

import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import {
  bindingMachine,
  writerReaders,
} from "../../src/workflow/review/binding/machine.ts";
import {
  BindingWorkSchema,
  ClearedPrefixSchema,
  ClearInputSchema,
  CommittedInputSchema,
  OpenedBindingSchema,
  OpenInputSchema,
  RetireInputSchema,
  StartInputSchema,
  ValidatedBindingSchema,
} from "../../src/workflow/review/binding/protocol.ts";
import { bindingStart } from "../arbitraries.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise } from "../logs.ts";
import {
  checkInput,
  coverage,
  observe,
  waitUntilQuiet,
} from "../machine-routing.ts";

test("routing: Binding correlates cancel, completes the commit, and drains queued clears before release", () =>
  runPromise(
    Effect.gen(function* bindingRouting() {
      const witness = coverage(bindingMachine);

      const producer = bindingStart.pipe(
        Arbitrary.filter(({ event }) => event.requestId.length > 0)
      );

      const [start] = yield* Arbitrary.sampleEffect(producer, {
        count: 1,
        seed: "routing:binding",
        size: 4,
      });

      assert.ok(start);
      const { input: spawnInput, event } = start;
      const { session } = spawnInput;
      const { actor: caller, request, requestId } = event;
      const seal = bareSeal({ ownerSession: session });

      const tail = [
        SealIdSchema.make("directorate-20260101000000-654321"),
        SealIdSchema.make("directorate-20260101000000-123456"),
      ];

      const startInput = {
        requestId,
        session,
        start: { actor: caller, request },
      };

      const plan = ValidatedBindingSchema.cases.FreshBinding.make({
        prior: undefined,
      });

      const opened = OpenedBindingSchema.make({
        seal,
        text: "opened",
      });

      const committed = BindingWorkSchema.cases.Committed.make({
        opened,
        prior: plan.prior,
        requestId,
      });

      const commits: SealId[] = [];
      const clearBatches = yield* Queue.unbounded<readonly SealId[]>();
      const clearing = yield* Queue.unbounded<true>();

      const acquire = Effect.fnUntraced(function* acquire() {
        const committing = yield* Deferred.make<true>();
        const commit = yield* Deferred.make<true>();
        const interrupted = yield* Deferred.make<true>();
        const reply = yield* Deferred.make<typeof requestId>();
        const tripped = yield* Deferred.make<typeof requestId>();
        const released = yield* Deferred.make<typeof requestId>();

        const actor = yield* createEffectActor(
          bindingMachine.provide({
            actions: {
              release: ({ requestId: id }) =>
                Deferred.succeed(released, id).pipe(Effect.asVoid),
              trip: ({ requestId: id }) =>
                Deferred.succeed(tripped, id).pipe(Effect.asVoid),
            },
            actors: {
              clear: createEffectLogic({
                effect: ({ input }) => {
                  assert.equal(input.session, session);

                  return Queue.offer(clearBatches, input.clears).pipe(
                    Effect.andThen(Queue.take(clearing)),
                    Effect.as(input.clears.length)
                  );
                },
                schemas: {
                  input: ClearInputSchema,
                  output: ClearedPrefixSchema,
                },
              }),
              finish: createEffectLogic({
                effect: ({ input }) =>
                  Effect.gen(function* finish() {
                    assert.equal(
                      input.opened.seal.id,
                      seal.id,
                      "Binding must finish the committed seal"
                    );
                    assert.equal(input.session, session);
                    yield* Deferred.succeed(reply, input.requestId);
                  }),
                schemas: { input: CommittedInputSchema },
              }),
              mark: createEffectLogic({
                effect: ({ input }) => {
                  assert.equal(input.opened, opened);
                  assert.equal(input.requestId, requestId);
                  assert.equal(input.session, session);

                  return Effect.void;
                },
                schemas: {
                  input: CommittedInputSchema,
                },
              }),
              open: createEffectLogic({
                effect: ({ input }) =>
                  Effect.gen(function* openOrTake() {
                    assert.equal(input.requestId, requestId);
                    assert.equal(input.plan, plan);
                    assert.equal(input.session, session);
                    assert.deepEqual(input.start, startInput.start);
                    yield* Deferred.succeed(committing, true);
                    yield* Deferred.await(commit);
                    commits.push(seal.id);

                    return committed;
                  }).pipe(
                    Effect.onInterrupt(() =>
                      Deferred.succeed(interrupted, true)
                    )
                  ),
                schemas: {
                  input: OpenInputSchema,
                  output: BindingWorkSchema.cases.Committed,
                },
              }),
              retire: createEffectLogic({
                effect: ({ input }) => {
                  assert.equal(input.prior, plan.prior);
                  assert.equal(input.requestId, requestId);
                  assert.equal(input.session, session);

                  return Effect.void;
                },
                schemas: { input: RetireInputSchema },
              }),
              validate: createEffectLogic({
                effect: ({ input }) => {
                  assert.equal(input.requestId, requestId);
                  assert.equal(input.session, session);
                  assert.deepEqual(input.start, startInput.start);

                  return Effect.succeed(plan);
                },
                schemas: {
                  input: StartInputSchema,
                  output: ValidatedBindingSchema,
                },
              }),
            },
          }),
          { input: spawnInput }
        );

        const trace = observe(actor, witness);
        yield* Effect.addFinalizer(() => Effect.sync(trace.close));

        return {
          actor,
          commit,
          committing,
          interrupted,
          released,
          reply,
          trace,
          tripped,
        };
      });

      checkInput(bindingMachine, spawnInput);

      const { actor, commit, committing, released, reply, trace, tripped } =
        yield* acquire();

      yield* waitUntilQuiet(actor);

      yield* trace.send({
        sealId: seal.id,
        type: "CLEAR_MARKER_IF",
      });
      assert.deepEqual(yield* Queue.take(clearBatches), [seal.id]);

      for (const sealId of tail) {
        yield* trace.send({ sealId, type: "CLEAR_MARKER_IF" });
      }

      yield* Queue.offer(clearing, true);

      assert.deepEqual(yield* Queue.take(clearBatches), tail);
      yield* Queue.offer(clearing, true);
      yield* waitUntilQuiet(actor);

      const accepted = yield* trace.send(event);

      assert.deepEqual(yield* writerReaders.receipt(Effect.succeed(accepted)), {
        accepted: requestId,
        busy: true,
      });
      yield* Deferred.await(committing);
      yield* trace.send({ requestId, type: "cancel" });
      assert.equal(yield* Deferred.await(tripped), requestId);
      yield* trace.send({ sealId: seal.id, type: "CLEAR_MARKER_IF" });
      assert.deepEqual(
        commits,
        [],
        "the held Binding commit has not completed"
      );
      yield* Deferred.succeed(commit, true);
      assert.deepEqual(yield* Queue.take(clearBatches), [seal.id]);
      assert.deepEqual(
        commits,
        [seal.id],
        "Binding adopts one committed change"
      );
      assert.equal(yield* Deferred.await(reply), requestId);
      assert.equal(yield* Deferred.await(released), requestId);

      for (const sealId of tail) {
        yield* trace.send({ sealId, type: "CLEAR_MARKER_IF" });
      }

      yield* Queue.offer(clearing, true);
      assert.deepEqual(yield* Queue.take(clearBatches), tail);
      yield* Queue.offer(clearing, true);
      yield* waitUntilQuiet(actor);
      yield* TestClock.adjust("29 seconds");
      assert.equal(actor.getSnapshot().status, "active");
      yield* TestClock.adjust("1 second");
      yield* waitFor(actor, (s) => s.status === "done");
      trace.assertNoRejections();

      const stopped = yield* acquire();
      yield* waitUntilQuiet(stopped.actor);
      yield* stopped.trace.send(event);
      yield* Deferred.await(stopped.committing);
      yield* Effect.sync(() => stopped.actor.stop());
      assert.equal(stopped.actor.getSnapshot().status, "stopped");
      yield* Deferred.await(stopped.interrupted);
      yield* Deferred.succeed(stopped.commit, true);
      assert.deepEqual(
        commits,
        [seal.id],
        "stop in flight must not publish the held open"
      );
      assert.equal(yield* Deferred.isDone(stopped.reply), false);
      assert.equal(yield* Deferred.isDone(stopped.released), false);
      stopped.trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
