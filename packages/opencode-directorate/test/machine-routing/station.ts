import { test } from "bun:test";
import assert from "node:assert/strict";

import {
  createEffectActor,
  createEffectEventStreamLogic,
  createEffectLogic,
  waitFor,
} from "@xstate/effect";
import { Arbitrary, Deferred, Effect, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { types } from "xstate";

import { ActivationIdSchema } from "../../src/platform/activation-id.ts";
import { HostLocationKeySchema } from "../../src/platform/host/records.ts";
import { Leased, Refused } from "../../src/platform/station.ts";
import { stationMachine } from "../../src/platform/station/machine/machine.ts";
import {
  hooksServing,
  stationQuiescent,
} from "../../src/platform/station/machine/selectors.ts";
import {
  continueTap,
  drainLocation,
  RouteItemSchema,
  STANDBY_RECHECK,
  StationAddressSchema,
  TAP_BACKOFF,
} from "../../src/platform/station/protocol.ts";
import { LeaseTokenSchema } from "../../src/records/lease/token.ts";
import { stationSubscription } from "../arbitraries.ts";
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

test("routing: Station gates subscription items, retries, deposes and then drains on host shutdown", async () => {
  await runPromise(
    Effect.gen(function* stationRouting() {
      const witness = coverage(stationMachine);
      const lease = yield* Deferred.make<undefined>();
      const loss = yield* Deferred.make<undefined>();
      const handling = yield* Deferred.make<undefined>();
      const handlingStarted = yield* Deferred.make<undefined>();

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
      const openings: number[] = [];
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

      const settle = Effect.fnUntraced(function* settleItem(item: number) {
        assert.equal(item, events[settled.length]?.item);
        settled.push(item);
        const gate = gates.get(item);
        assert.ok(gate);
        yield* Deferred.completeWith(gate, Effect.undefined);
      });

      const machine = stationMachine.provide({
        actions: {
          openTap: ({ item, activation, location }) =>
            Effect.sync(() => {
              assert.equal(activation, input.activation);
              assert.equal(location, input.location);
              openings.push(item);
            }).pipe(Effect.andThen(settle(item))),
          settle: ({ item }) => settle(item),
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
                : Effect.succeed(
                    Leased.make({
                      token: LeaseTokenSchema.make(`lease-${claims}`),
                    })
                  );
            })
          ),
          boot: createEffectLogic(
            Effect.suspend(() => {
              boots += 1;

              return boots === 1
                ? Effect.sync(() => {
                    throw new Error("boot refused");
                  })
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
          route: createEffectLogic({
            effect: ({ input }) =>
              Effect.gen(function* route() {
                routes.push(input.item);

                if (input.item === firstItem.item) {
                  yield* Deferred.succeed(handlingStarted, undefined);
                  yield* Deferred.await(handling);
                }

                return {
                  item: input.item,
                  outcome:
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
        location: HostLocationKeySchema.make("/routing"),
      };

      checkInput(stationMachine, input);
      const actor = yield* createEffectActor(machine, { input });
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));

      const standby = waitFor(
        actor,
        (snapshot) => !hooksServing(snapshot) && stationQuiescent(snapshot)
      );

      yield* Deferred.completeWith(lease, Effect.undefined);
      yield* standby;
      yield* TestClock.adjust(STANDBY_RECHECK);
      yield* trace.awaitHandled("SUBSCRIBED");
      yield* trace.awaitHandled("ITEM");
      yield* Deferred.await(handlingStarted);
      assert.deepEqual(emitted, [batch.opened.item, firstItem.item]);
      yield* Deferred.completeWith(handling, Effect.undefined);
      const completed = gates.get(lastItem.item);
      assert.ok(completed);
      yield* Deferred.await(completed);
      assert.deepEqual(
        settled,
        first.map(({ item }) => item)
      );
      yield* TestClock.adjust(TAP_BACKOFF);
      yield* trace.awaitHandled("SUBSCRIBED", 1);
      const retried = gates.get(reopened.item);
      assert.ok(retried);
      yield* Deferred.await(retried);
      yield* TestClock.adjust(TAP_BACKOFF);
      yield* trace.awaitHandled("SUBSCRIBED", 2);
      const restarted = gates.get(afterFailure.item);
      assert.ok(restarted);
      yield* Deferred.await(restarted);
      yield* Deferred.completeWith(loss, Effect.undefined);
      yield* standby;
      yield* TestClock.adjust(STANDBY_RECHECK);
      yield* waitFor(actor, (s) => s.status === "done");
      assert.deepEqual(
        emitted,
        events.map(({ item }) => item)
      );
      assert.deepEqual(settled, emitted.slice(0, -1));
      assert.deepEqual(openings, [
        batch.opened.item,
        reopened.item,
        afterFailure.item,
        afterLoss.item,
      ]);
      assert.deepEqual(
        routes,
        [...batch.items, shutdown].map(({ item }) => item)
      );
      trace.assertNoRejections();

      witness.assertComplete();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );
});
