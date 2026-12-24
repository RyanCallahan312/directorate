import { afterEach, test } from "bun:test";
// Tripwire for Station's event tap (plan §7, Phase 0 spike 5): `createEffectEventStreamLogic` relays each item to the
// parent as soon as the stream yields it, without waiting for the parent to handle the last one; a per-item completion
// gate inside the stream is what holds item N + 1 back until the parent finished item N.
import assert from "node:assert/strict";

import {
  createEffectActor,
  createEffectEventStreamLogic,
  createEffectLogic,
  setupEffect,
  waitFor,
} from "@xstate/effect";
import { Context, Deferred, Effect, Option, Ref, Schema, Stream } from "effect";

import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const ITEMS = 3;

class Tap extends Context.Service<
  Tap,
  {
    readonly trace: Ref.Ref<readonly string[]>;
    /** Whether item N + 1 waits for item N's completion. */
    readonly gated: boolean;
    readonly gates: Map<number, Deferred.Deferred<true>>;
  }
>()("test/Tap") {}

const record = (line: string) =>
  Tap.use(({ trace }) => Ref.update(trace, (lines) => [...lines, line]));

const ItemSchema = Schema.Struct({
  item: Schema.Finite,
  type: Schema.Literal("ITEM"),
});

// One item per pull: item N + 1 is pulled only after item N's gate (when gated) opens.
const events = createEffectEventStreamLogic(
  Stream.unwrap(
    Tap.use(({ gated, gates }) =>
      Effect.succeed(
        Stream.unfold(1, (item) =>
          Effect.gen(function* pull() {
            const previous = gates.get(item - 1);

            if (gated && previous) {
              yield* Deferred.await(previous);
            }

            if (item > ITEMS) {
              return yield* Effect.undefined;
            }

            gates.set(item, yield* Deferred.make<true>());
            yield* record(`pulled ${item}`);

            return [ItemSchema.make({ item, type: "ITEM" }), item + 1] as const;
          })
        )
      )
    )
  )
);

// The parent's asynchronous handling of one item.
const handle = createEffectLogic({
  effect: ({ input }) =>
    record(`handling ${input.item}`).pipe(
      Effect.andThen(Effect.yieldNow),
      Effect.andThen(record(`handled ${input.item}`)),
      Effect.as(input.item)
    ),
  schemas: { input: Schema.Struct({ item: Schema.Finite }) },
});

const GateSchema = Schema.Struct({ item: Schema.Finite });

const station = setupEffect({
  actions: {
    // The consumer opens item N's gate once the parent finished handling it.
    complete: ({ item }) =>
      Tap.use(({ gates }) =>
        Option.match(Option.fromNullishOr(gates.get(item)), {
          onNone: () => Effect.void,
          onSome: (gate) => Deferred.succeed(gate, true).pipe(Effect.asVoid),
        })
      ),
  },
  actors: { events, handle },
  schemas: {
    actions: { complete: { params: GateSchema } },
    context: Schema.Struct({
      current: Schema.Finite,
      handled: Schema.Array(Schema.Finite),
    }),
    events: { ITEM: ItemSchema },
  },
}).createMachine({
  context: { current: 0, handled: [] },
  states: {
    tap: { invoke: { src: "events" } },
    work: {
      initial: "idle",
      states: {
        handling: {
          invoke: {
            input: ({ context }) => ({ item: context.current }),
            onDone: ({ actions, context, event, self }, enq) => {
              enq(actions.complete, { item: event.output, self });

              return {
                context: {
                  ...context,
                  handled: [...context.handled, event.output],
                },
                target: "idle",
              };
            },
            src: "handle",
          },
        },
        idle: {
          on: {
            ITEM: ({ context, event }) => ({
              context: { ...context, current: event.item },
              target: "handling",
            }),
          },
        },
      },
    },
  },
  type: "parallel",
});

const tap = Effect.fnUntraced(function* make(gated: boolean) {
  return Tap.of({
    gated,
    gates: new Map(),
    trace: yield* Ref.make<readonly string[]>([]),
  });
});

test("a gated event stream pulls item N + 1 only after the parent finished handling item N", async () => {
  await runPromise(
    Effect.gen(function* gated() {
      const service = yield* tap(true);

      yield* Effect.gen(function* run() {
        const actor = yield* createEffectActor(station);

        const done = yield* waitFor(
          actor,
          (s) => s.context.handled.length === ITEMS,
          {
            timeout: "5 seconds",
          }
        );

        assert.deepEqual(done.context.handled, [1, 2, 3]);
      }).pipe(Effect.scoped, Effect.provideService(Tap, service));

      assert.deepEqual(yield* Ref.get(service.trace), [
        "pulled 1",
        "handling 1",
        "handled 1",
        "pulled 2",
        "handling 2",
        "handled 2",
        "pulled 3",
        "handling 3",
        "handled 3",
      ]);
    })
  );
});

test("without the gate, the event stream relays ahead of the parent's handling, and a busy parent drops the items", async () => {
  await runPromise(
    Effect.gen(function* ungated() {
      const service = yield* tap(false);

      yield* Effect.gen(function* run() {
        const actor = yield* createEffectActor(station);

        const done = yield* waitFor(
          actor,
          (s) => s.context.handled.length > 0,
          {
            timeout: "5 seconds",
          }
        );

        // Items 2 and 3 reached the parent while it was `handling` item 1, which does not accept ITEM.
        yield* waitFor(actor, (s) => s.matches({ work: "idle" }));

        assert.deepEqual(done.context.handled, [1]);
        assert.deepEqual(actor.getSnapshot().context.handled, [1]);
      }).pipe(Effect.scoped, Effect.provideService(Tap, service));

      assert.deepEqual(yield* Ref.get(service.trace), [
        "pulled 1",
        "pulled 2",
        "pulled 3",
        "handling 1",
        "handled 1",
      ]);
    })
  );
});
