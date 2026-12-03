import assert from "node:assert/strict";
import { test } from "node:test";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Arbitrary, Deferred, Effect, Queue } from "effect";
import { TestClock } from "effect/testing";

import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import { bindingMachine } from "../../src/workflow/review/binding/machine/machine.ts";
import {
  BindingInputSchema,
  BindingRecoveredSchema,
  ClearedPrefixSchema,
  ClearInputSchema,
  CommittedBindingSchema,
  CommittedInputSchema,
  FinishInputSchema,
  MarkerWrittenSchema,
  NoOutputSchema,
  OpenedBindingSchema,
  OpenInputSchema,
  OpenOutputSchema,
  ReservedBindingSchema,
  ReserveInputSchema,
  RetireInputSchema,
  StartInputSchema,
  ValidatedBindingSchema,
} from "../../src/workflow/review/binding/protocol.ts";
import { bindingStart } from "../arbitraries.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise } from "../logs.ts";
import { checkInput, coverage, observe } from "../machine-routing.ts";

test("routing: Binding admits START only when idle, correlates cancel, and clears before yielding", () =>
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

      const reserved = ReservedBindingSchema.make({ plan, proposed: seal.id });

      const opened = OpenedBindingSchema.cases.CapturedBinding.make({
        seal,
        text: "opened",
      });

      const committed = OpenOutputSchema.make({
        opened,
        plan,
        requestId,
        start: startInput.start,
      });

      const commits: SealId[] = [];
      const clearBatches = yield* Queue.unbounded<readonly SealId[]>();
      const clearing = yield* Queue.unbounded<true>();

      const acquire = Effect.fnUntraced(function* acquire(conflict: boolean) {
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
                    assert.ok(
                      CommittedBindingSchema.isAnyOf(["LiveCommit"])(
                        input.commit
                      )
                    );
                    assert.equal(
                      input.commit.opened.seal.id,
                      seal.id,
                      "Binding must finish the committed seal"
                    );
                    assert.equal(input.session, session);
                    assert.equal(input.marked, true);
                    yield* Deferred.succeed(reply, input.commit.requestId);
                  }),
                schemas: { input: FinishInputSchema, output: NoOutputSchema },
              }),
              link: createEffectLogic({
                effect: ({ input }) => {
                  assert.deepEqual(input, { commit: committed, session });

                  return Effect.void;
                },
                schemas: {
                  input: CommittedInputSchema,
                  output: NoOutputSchema,
                },
              }),
              mark: createEffectLogic({
                effect: ({ input }) => {
                  assert.deepEqual(input, { commit: committed, session });

                  return Effect.succeed(true);
                },
                schemas: {
                  input: CommittedInputSchema,
                  output: MarkerWrittenSchema,
                },
              }),
              open: createEffectLogic({
                effect: ({ input }) =>
                  Effect.gen(function* openOrTake() {
                    assert.equal(input.requestId, requestId);
                    assert.equal(input.proposed, seal.id);
                    assert.deepEqual(input, { ...startInput, ...reserved });
                    yield* Deferred.succeed(committing, true);
                    yield* Deferred.await(commit);
                    commits.push(seal.id);

                    return committed;
                  }).pipe(
                    Effect.onInterrupt(() =>
                      Deferred.succeed(interrupted, true)
                    )
                  ),
                schemas: { input: OpenInputSchema, output: OpenOutputSchema },
              }),
              recover: createEffectLogic({
                effect: ({ input }) => {
                  assert.equal(input.session, session);

                  return Effect.succeed(
                    conflict
                      ? BindingRecoveredSchema.cases.RetainedIntentConflict.make(
                          {}
                        )
                      : BindingRecoveredSchema.cases.NoPendingBinding.make({})
                  );
                },
                schemas: {
                  input: BindingInputSchema,
                  output: BindingRecoveredSchema,
                },
              }),
              reserve: createEffectLogic({
                effect: ({ input }) => {
                  assert.deepEqual(input, { ...startInput, plan });

                  return Effect.succeed(reserved);
                },
                schemas: {
                  input: ReserveInputSchema,
                  output: ReservedBindingSchema,
                },
              }),
              retire: createEffectLogic({
                effect: ({ input }) => {
                  assert.deepEqual(input, {
                    prior: plan.prior,
                    requestId,
                    session,
                  });

                  return Effect.void;
                },
                schemas: { input: RetireInputSchema, output: NoOutputSchema },
              }),
              validate: createEffectLogic({
                effect: ({ input }) => {
                  assert.equal(input.requestId, requestId);
                  assert.deepEqual(input, startInput);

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
      const { actor: first, trace: conflict } = yield* acquire(true);
      yield* waitFor(first, (s) => s.matches("conflict"));
      yield* TestClock.adjust("29 seconds");
      assert.ok(first.getSnapshot().matches("conflict"));
      yield* TestClock.adjust("1 second");
      yield* waitFor(first, (s) => s.matches("released"));
      conflict.assertNoRejections();

      const { actor, commit, committing, released, reply, trace, tripped } =
        yield* acquire(false);

      yield* waitFor(actor, (s) => s.matches("idle"));

      assert.ok(
        (yield* trace.send({
          sealId: seal.id,
          type: "CLEAR_MARKER_IF",
        })).matches("clearing.draining")
      );
      assert.deepEqual(yield* Queue.take(clearBatches), [seal.id]);

      for (const sealId of tail) {
        yield* trace.send({ sealId, type: "CLEAR_MARKER_IF" });
      }

      yield* Queue.offer(clearing, true);

      const drainedPrefix = yield* waitFor(
        actor,
        (s) => s.matches("idle") || s.context.clears[0] !== seal.id
      );

      assert.ok(
        drainedPrefix.matches("clearing.draining"),
        "ordinary clear must drain the appended batch"
      );
      assert.deepEqual(
        drainedPrefix.context.clears,
        tail,
        "ordinary clear must retain the appended order"
      );
      assert.deepEqual(yield* Queue.take(clearBatches), tail);
      yield* Queue.offer(clearing, true);
      assert.deepEqual(
        (yield* waitFor(actor, (s) => s.matches("idle"))).context.clears,
        []
      );

      const accepted = yield* trace.send(event);

      assert.ok(accepted.matches("changing.validate"));
      assert.equal(accepted.context.accepted, requestId);
      yield* Deferred.await(committing);
      assert.ok(
        (yield* trace.send({ requestId, type: "cancel" })).matches(
          "changing.openOrTake"
        ),
        "Binding cancel must not exit openOrTake during commit"
      );
      assert.equal(yield* Deferred.await(tripped), requestId);
      yield* trace.send({ sealId: seal.id, type: "CLEAR_MARKER_IF" });
      assert.deepEqual(
        commits,
        [],
        "the held Binding commit has not completed"
      );
      assert.ok(actor.getSnapshot().matches("changing.openOrTake"));
      yield* Deferred.succeed(commit, true);
      yield* waitFor(actor, (s) => s.matches("clearing.draining"));
      assert.deepEqual(yield* Queue.take(clearBatches), [seal.id]);
      assert.deepEqual(
        commits,
        [seal.id],
        "Binding adopts one committed change"
      );
      assert.equal(yield* Deferred.await(reply), requestId);
      assert.equal(yield* Deferred.await(released), requestId);
      assert.ok(
        (yield* trace.send({ type: "YIELD" })).matches("clearing.yielding"),
        "Binding must finish the marker clear before yielding"
      );

      for (const sealId of tail) {
        yield* trace.send({ sealId, type: "CLEAR_MARKER_IF" });
      }

      yield* Queue.offer(clearing, true);
      const yielded = yield* waitFor(actor, (s) => s.matches("released"));
      assert.deepEqual(
        yielded.context.clears,
        tail,
        "yield only consumes the in-flight prefix"
      );
      assert.equal(
        yield* Queue.size(clearBatches),
        0,
        "yield must not restart or start another clear"
      );
      trace.assertNoRejections();

      const stopped = yield* acquire(false);
      yield* waitFor(stopped.actor, (s) => s.matches("idle"));
      yield* stopped.trace.send(event);
      yield* Deferred.await(stopped.committing);
      assert.ok(stopped.actor.getSnapshot().matches("changing.openOrTake"));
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
