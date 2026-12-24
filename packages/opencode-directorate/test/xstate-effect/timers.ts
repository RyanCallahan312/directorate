import { afterEach, test } from "bun:test";
// Tripwires for the timing assumptions the live Review and Ship machines rest on (plan §7, Phase 0 spikes 1 and 2):
// `after` delays computed from context and re-armed on re-entry under Effect's `TestClock`, `always` re-evaluated after an
// invocation's `onDone`, and a parallel region's timer leaving a sibling's invocation alone.
import assert from "node:assert/strict";

import {
  createEffectActor,
  createEffectLogic,
  sendAndAwait,
  setupEffect,
  waitFor,
} from "@xstate/effect";
import { Context, Deferred, Duration, Effect, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";

import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const WindowSchema = Schema.Struct({
  drainIn: Schema.Duration,
  lockIn: Schema.Duration,
});

// The budget clock: `classify` picks the phase, and each phase's `after` delay is read from context when it is entered.
const budget = setupEffect({
  delays: {
    untilDrain: ({ context }) => Duration.toMillis(context.drainIn),
    untilLock: ({ context }) => Duration.toMillis(context.lockIn),
  },
  schemas: {
    context: WindowSchema.mapFields((fields) => ({
      ...fields,
      entries: Schema.Finite,
    })),
    events: {
      PROBE: Schema.Struct({}),
      WINDOW_CHANGED: WindowSchema,
    },
    input: WindowSchema,
  },
}).createMachine({
  context: ({ input }) => ({ ...input, entries: 0 }),
  initial: "open",
  states: {
    open: {
      states: {
        window: {
          initial: "classify",
          on: {
            WINDOW_CHANGED: ({ context, event }) => ({
              context: {
                ...context,
                drainIn: event.drainIn,
                lockIn: event.lockIn,
              },
              target: ".classify",
            }),
          },
          states: {
            classify: { always: { target: "normal" } },
            drain: { after: { untilLock: { target: "locked" } } },
            locked: {},
            normal: {
              after: { untilDrain: { target: "drain" } },
              entry: ({ context }) => ({
                context: { ...context, entries: context.entries + 1 },
              }),
            },
          },
        },
        work: { on: { PROBE: {} } },
      },
      type: "parallel",
    },
  },
});

test("an `after` delay function reads context, and re-entering on WINDOW_CHANGED cancels the pending timer and re-arms it with the new delay", async () => {
  await runPromise(
    Effect.gen(function* rearmed() {
      const actor = yield* createEffectActor(budget, {
        input: { drainIn: Duration.seconds(1), lockIn: Duration.millis(500) },
      });

      // Every timer offers its event to the mailbox before a later probe, so a processed probe proves the timers due by
      // now have fired.
      const at = (elapsed: Duration.Input) =>
        TestClock.adjust(elapsed).pipe(
          Effect.andThen(Effect.yieldNow),
          Effect.andThen(sendAndAwait(actor, { type: "PROBE" })),
          Effect.map((s) => s.value)
        );

      assert.deepEqual(actor.getSnapshot().value, {
        open: { window: "normal", work: {} },
      });

      // 600 ms in, the deadline moves out: the 1000 ms drain timer must not fire at 1000 ms.
      assert.deepEqual((yield* at("600 millis")).open.window, "normal");

      yield* sendAndAwait(actor, {
        drainIn: Duration.seconds(2),
        lockIn: Duration.millis(500),
        type: "WINDOW_CHANGED",
      });

      assert.equal(actor.getSnapshot().context.entries, 2);

      // At t = 1000 the old timer would have fired: it was cancelled. The new one fires at t = 600 + 2000.
      assert.deepEqual((yield* at("400 millis")).open.window, "normal");
      assert.deepEqual((yield* at("1599 millis")).open.window, "normal");
      assert.deepEqual((yield* at("1 millis")).open.window, "drain");
      assert.deepEqual((yield* at("499 millis")).open.window, "drain");
      assert.deepEqual((yield* at("1 millis")).open.window, "locked");

      // From `locked`, a later deadline re-enters `classify` and arms a fresh drain timer.
      yield* sendAndAwait(actor, {
        drainIn: Duration.millis(300),
        lockIn: Duration.millis(100),
        type: "WINDOW_CHANGED",
      });

      assert.deepEqual(actor.getSnapshot().value.open.window, "normal");
      assert.deepEqual((yield* at("300 millis")).open.window, "drain");
      assert.deepEqual((yield* at("100 millis")).open.window, "locked");
      assert.equal(actor.getSnapshot().context.entries, 3);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );
});

class Source extends Context.Service<
  Source,
  {
    readonly started: Ref.Ref<number>;
    readonly interrupted: Ref.Ref<number>;
    readonly release: Deferred.Deferred<number>;
  }
>()("test/Source") {}

const fetchReady = createEffectLogic({
  effect: Source.use(({ release, started }) =>
    Ref.update(started, (n) => n + 1).pipe(
      Effect.andThen(Deferred.await(release))
    )
  ),
});

const fetchSlow = createEffectLogic({
  effect: Source.use(({ interrupted, release, started }) =>
    Ref.update(started, (n) => n + 1).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.onInterrupt(() => Ref.update(interrupted, (n) => n + 1))
    )
  ),
});

const gated = setupEffect({
  actors: { fetchReady },
  schemas: {
    context: Schema.Struct({ value: Schema.Finite }),
    events: { GO: Schema.Struct({}) },
  },
}).createMachine({
  context: { value: 0 },
  initial: "idle",
  states: {
    done: {},
    idle: { on: { GO: { target: "waiting" } } },
    // `always` reads the context the invocation's `onDone` wrote, though `onDone` itself targets nothing.
    waiting: {
      always: ({ context }) =>
        context.value > 0 ? { target: "done" } : undefined,
      invoke: {
        onDone: ({ context, event }) => ({
          context: { ...context, value: event.output },
        }),
        src: "fetchReady",
      },
    },
  },
});

const provideSource = Effect.gen(function* source() {
  return Source.of({
    interrupted: yield* Ref.make(0),
    release: yield* Deferred.make<number>(),
    started: yield* Ref.make(0),
  });
});

test("`always` re-evaluates after a targetless invoke.onDone updates context", async () => {
  await runPromise(
    Effect.gen(function* reevaluated() {
      const source = yield* provideSource;

      yield* Effect.gen(function* run() {
        const actor = yield* createEffectActor(gated);

        assert.equal(
          (yield* sendAndAwait(actor, { type: "GO" })).value,
          "waiting"
        );

        yield* Deferred.succeed(source.release, 7);

        const done = yield* waitFor(actor, (s) => s.matches("done"));

        assert.equal(done.context.value, 7);
      }).pipe(Effect.scoped, Effect.provideService(Source, source));
    })
  );
});

// Two regions: `work` waits on a slow invocation while `clock` re-enters itself every 100 ms.
const regions = setupEffect({
  actors: { fetchSlow },
  schemas: { context: Schema.Struct({ ticks: Schema.Finite }) },
}).createMachine({
  context: { ticks: 0 },
  states: {
    clock: {
      initial: "tick",
      states: {
        tick: {
          after: {
            100: ({ context }) => ({
              context: { ...context, ticks: context.ticks + 1 },
              reenter: true,
              target: "tick",
            }),
          },
        },
      },
    },
    work: {
      initial: "fetching",
      states: {
        fetched: {},
        fetching: {
          invoke: { onDone: { target: "fetched" }, src: "fetchSlow" },
        },
      },
    },
  },
  type: "parallel",
});

test("a timer re-entering one parallel region does not interrupt or restart a sibling region's invocation", async () => {
  await runPromise(
    Effect.gen(function* siblings() {
      const source = yield* provideSource;

      yield* Effect.gen(function* run() {
        const actor = yield* createEffectActor(regions);

        for (let tick = 1; tick <= 3; tick += 1) {
          yield* TestClock.adjust(100);
          yield* waitFor(actor, (s) => s.context.ticks === tick);
        }

        assert.equal(yield* Ref.get(source.started), 1);
        assert.equal(yield* Ref.get(source.interrupted), 0);
        assert.ok(actor.getSnapshot().matches({ work: "fetching" }));

        yield* Deferred.succeed(source.release, 1);
        yield* waitFor(actor, (s) => s.matches({ work: "fetched" }));

        assert.equal(yield* Ref.get(source.started), 1);
        assert.equal(yield* Ref.get(source.interrupted), 0);
      }).pipe(
        Effect.scoped,
        Effect.provideService(Source, source),
        Effect.provide(TestClock.layer())
      );
    })
  );
});
