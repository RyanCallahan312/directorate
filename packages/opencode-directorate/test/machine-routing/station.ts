import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createEffectActor,
  createEffectEventStreamLogic,
  createEffectLogic,
  waitFor,
} from "@xstate/effect";
import { Arbitrary, DateTime, Deferred, Effect, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { types } from "xstate";

import { ActivationIdSchema } from "../../src/platform/activation-id.ts";
import { Leased, Refused } from "../../src/platform/station.ts";
import { stationMachine } from "../../src/platform/station/machine/machine.ts";
import {
  continueTap,
  drainLocation,
  MarkSubscriptionSchema,
  RouteItemSchema,
  STANDBY_RECHECK,
  StationAddressSchema,
  TAP_BACKOFF,
} from "../../src/platform/station/protocol.ts";
import { machineSchemaRoots, stationSubscription } from "../arbitraries.ts";
import { runPromise } from "../logs.ts";
import { checkInput, coverage, observe } from "../machine-routing.ts";

const StreamEvent = Schema.Struct({
  item: Schema.Finite,
  type: Schema.Literals(["SUBSCRIBED", "ITEM"]),
});

class TapFailed extends Schema.TaggedError<
  TapFailed,
  { readonly brand: unique symbol }
>()("TapFailed", {
  message: Schema.String,
}) {}

test("routing: Station gates subscription items, retries, deposes and then drains on host shutdown", () =>
  runPromise(
    Effect.gen(function* stationRouting() {
      const witness = coverage(stationMachine);
      const lease = yield* Deferred.make<undefined>();
      const loss = yield* Deferred.make<undefined>();
      const marking = yield* Deferred.make<undefined>();
      const handling = yield* Deferred.make<undefined>();

      const [batch] = yield* Arbitrary.sampleEffect(stationSubscription, {
        count: 1,
        seed: "routing:station",
        size: 4,
      });

      assert.ok(batch);
      const [firstItem] = batch.items;
      const lastItem = batch.items.at(-1);
      assert.ok(firstItem && lastItem);

      const reopened = StreamEvent.make({
        item: lastItem.item + 1,
        type: "SUBSCRIBED",
      });

      const afterFailure = StreamEvent.make({
        item: lastItem.item + 2,
        type: "SUBSCRIBED",
      });

      const afterLoss = StreamEvent.make({
        item: lastItem.item + 3,
        type: "SUBSCRIBED",
      });

      const shutdown = StreamEvent.make({
        item: lastItem.item + 4,
        type: "ITEM",
      });

      const first = [batch.opened, ...batch.items];
      const events = [...first, reopened, afterFailure, afterLoss, shutdown];

      const gates = new Map<number, Deferred.Deferred<undefined>>();

      for (const { item } of events) {
        gates.set(item, yield* Deferred.make<undefined>());
      }

      const emitted: number[] = [];
      const settled: number[] = [];
      const routes: number[] = [];
      const marks: (number | undefined)[] = [];
      let subscriptions = 0;
      let claims = 0;
      let boots = 0;

      const stream = (
        items: readonly (typeof StreamEvent.Type)[],
        end: "done" | "failed" | "hold"
      ) =>
        Stream.unfold(0, (index) =>
          Effect.gen(function* nextItem() {
            const previous = items[index - 1];

            if (previous) {
              const gate = gates.get(previous.item);
              assert.ok(gate);
              yield* Deferred.await(gate);
            }

            const next = items[index];

            if (!next) {
              if (end === "failed") {
                return yield* TapFailed.make({
                  message: "host subscription failed",
                });
              }

              return end === "done" ? undefined : yield* Effect.never;
            }

            emitted.push(next.item);

            return [next, index + 1] as const;
          })
        );

      const markOutput = machineSchemaRoots(stationMachine).roots.find(
        ({ name }) => name === "station.logic.mark.output"
      );

      assert.ok(markOutput);

      const machine = stationMachine.provide({
        actions: {
          settle: ({ item }) =>
            Effect.gen(function* settle() {
              assert.equal(item, events[settled.length]?.item);
              settled.push(item);
              const gate = gates.get(item);
              assert.ok(gate);
              yield* Deferred.completeWith(gate, Effect.undefined);
            }),
          standby: () => Effect.void,
        },
        actors: {
          acquire: createEffectLogic(
            Effect.suspend<Leased | Refused, never, never>(() => {
              claims += 1;

              return claims === 1
                ? Deferred.await(lease).pipe(
                    Effect.as(Refused.make({ pid: 101 }))
                  )
                : Effect.succeed(Leased.make({ token: `lease-${claims}` }));
            })
          ),
          boot: createEffectLogic(
            Effect.suspend(() => {
              boots += 1;

              return boots === 1
                ? Effect.die(new Error("boot refused"))
                : Effect.undefined;
            })
          ),
          depose: createEffectLogic({
            effect: Effect.succeed(Refused.make({ pid: 101 })),
            schemas: { input: StationAddressSchema },
          }),
          drain: createEffectLogic({
            effect: Effect.void,
            schemas: { input: StationAddressSchema },
          }),
          events: createEffectEventStreamLogic(
            Stream.suspend(() => {
              subscriptions += 1;

              if (subscriptions === 1) {
                return stream(first, "done");
              }

              if (subscriptions === 2) {
                return stream([reopened], "failed");
              }

              if (subscriptions === 3) {
                return stream([afterFailure], "hold");
              }

              return stream([afterLoss, shutdown], "hold");
            })
          ),
          guard: createEffectLogic({
            effect: ({ input }) =>
              input.lease === "lease-2" ? Deferred.await(loss) : Effect.never,
            schemas: { input: types<{ lease: string }>() },
          }),
          mark: createEffectLogic({
            effect: ({ input }) =>
              Effect.gen(function* mark() {
                if (!input.resubscribed) {
                  yield* Deferred.await(marking);
                }

                let result: number | undefined = 456;

                if (input.resubscribed) {
                  result = marks.length === 1 ? undefined : 789;
                }

                const receipt = {
                  item: input.item,
                  window:
                    result === undefined
                      ? undefined
                      : DateTime.makeUnsafe(result),
                };

                assert.ok(
                  Schema.is(Schema.toType(markOutput.schema))(receipt),
                  "Station mark output matches its declared schema"
                );
                marks.push(result);

                return receipt;
              }),
            schemas: { input: MarkSubscriptionSchema },
          }),
          route: createEffectLogic({
            effect: ({ input }) =>
              Effect.gen(function* route() {
                routes.push(input.item);
                assert.equal(
                  input.window && DateTime.toEpochMillis(input.window),
                  input.item === firstItem.item || input.item === shutdown.item
                    ? 456
                    : undefined
                );

                if (input.item === firstItem.item) {
                  yield* Deferred.await(handling);
                }

                return {
                  item: input.item,
                  verdict:
                    input.item === shutdown.item ? drainLocation : continueTap,
                };
              }),
            schemas: { input: RouteItemSchema },
          }),
        },
      });

      // Shutdown is produced by routing the host item, not an externally injected internal event.
      const input = {
        activation: ActivationIdSchema.make("routing"),
        location: "/routing",
      };

      checkInput(stationMachine, input);
      const actor = yield* createEffectActor(machine, { input });
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));

      const inTap = (state: "handling" | "idle" | "marking") =>
        waitFor(actor, (s) =>
          s.matches({ active: { tap: { subscribing: state } } })
        );

      yield* Deferred.completeWith(lease, Effect.undefined);
      yield* waitFor(actor, (s) => s.matches("standby"));
      yield* TestClock.adjust(STANDBY_RECHECK);
      yield* inTap("marking");
      assert.deepEqual(emitted, [batch.opened.item]);
      yield* Deferred.completeWith(marking, Effect.undefined);
      yield* trace.awaitHandled("ITEM");
      yield* inTap("handling");
      assert.deepEqual(emitted, [batch.opened.item, firstItem.item]);
      yield* Deferred.completeWith(handling, Effect.undefined);
      yield* waitFor(actor, (s) => s.matches({ active: { tap: "backoff" } }));
      assert.deepEqual(
        settled,
        first.map(({ item }) => item)
      );
      yield* TestClock.adjust(TAP_BACKOFF);
      yield* trace.awaitHandled("SUBSCRIBED", 1);
      yield* waitFor(actor, (s) => s.matches({ active: { tap: "backoff" } }));
      assert.deepEqual(
        marks,
        [456, undefined],
        "the first retry can mark with no window"
      );
      yield* TestClock.adjust(TAP_BACKOFF);
      yield* trace.awaitHandled("SUBSCRIBED", 2);
      yield* inTap("idle");
      const restarted = gates.get(afterFailure.item);
      assert.ok(restarted);
      yield* Deferred.await(restarted);
      const { window } = actor.getSnapshot().context;
      assert.ok(Schema.is(Schema.DateTimeUtc)(window));
      assert.equal(
        DateTime.toEpochMillis(window),
        789,
        "Station must recognize a resubscription after stream failure"
      );
      yield* Deferred.completeWith(loss, Effect.undefined);
      yield* waitFor(actor, (s) => s.matches("standby"));
      yield* TestClock.adjust(STANDBY_RECHECK);
      yield* waitFor(actor, (s) => s.matches("closed"));
      assert.deepEqual(
        emitted,
        events.map(({ item }) => item)
      );
      assert.deepEqual(settled, emitted);
      assert.deepEqual(marks, [456, undefined, 789, 456]);
      assert.deepEqual(
        routes,
        [...batch.items, shutdown].map(({ item }) => item)
      );
      trace.assertNoRejections();

      const subscriptionEnds = trace
        .transitions()
        .flatMap(({ event }) =>
          Schema.is(Schema.String)(event.actorId) &&
          event.actorId.includes(".tap.subscribing:")
            ? [event.type]
            : []
        );

      assert.deepEqual(
        subscriptionEnds,
        ["xstate.done.actor", "xstate.error.actor"],
        "Station retries distinct normal and failed stream completions"
      );
      witness.assertComplete();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
