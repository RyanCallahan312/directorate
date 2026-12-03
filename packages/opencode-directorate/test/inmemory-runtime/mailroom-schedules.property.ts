import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";

import {
  createEffectActor,
  createEffectLogic,
  setupEffect,
} from "@xstate/effect";
import {
  Arbitrary,
  Clock,
  Context,
  Data,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  Result,
  Schema,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";

import {
  claimKey,
  writerCapabilities,
  WriterClaims,
} from "../../src/platform/claims.ts";
import { KeyedActorFamily, Mailroom } from "../../src/platform/mailroom.ts";
import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import type { Channel } from "../../src/platform/reply-channel.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";
import { readersFor } from "../machine-protocol/family-readers.ts";
import { check } from "../property.ts";

afterEach(verifyLogs);

class Declined extends Data.TaggedError("ScheduleDeclined") {}

const Write = Schema.Struct({
  amount: Schema.Finite,
  requestId: RequestIdSchema,
});

const WriteInput = Schema.Struct({ ...Write.fields, key: Schema.String });

const event = (amount: number) => (requestId: typeof RequestIdSchema.Type) => ({
  amount,
  requestId,
  type: "WRITE" as const,
});

class Desk extends Context.Service<
  Desk,
  {
    readonly write: (key: string, amount: number) => Effect.Effect<number>;
    readonly reply: Channel<number, Declined>["reply"];
  }
>()("test/MailroomScheduleDesk") {}

const write = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* effect() {
      const desk = yield* Desk;

      const reply =
        input.amount < 0
          ? Exit.fail(new Declined())
          : Exit.succeed(yield* desk.write(input.key, input.amount));

      yield* desk.reply(input.requestId, reply);
    }).pipe(Effect.uninterruptible),
  schemas: { input: WriteInput },
});

const writer = setupEffect({
  actors: { write },
  schemas: {
    context: WriteInput,
    events: {
      CANCEL: Schema.Struct({ requestId: RequestIdSchema }),
      WRITE: Write,
    },
    input: Schema.Struct({ key: Schema.String }),
  },
}).createMachine({
  context: ({ input }) => ({
    amount: 0,
    key: input.key,
    requestId: RequestIdSchema.make("none"),
  }),
  initial: "idle",
  states: {
    idle: {
      on: {
        WRITE: ({ context, event: input }) => ({
          context: {
            ...context,
            amount: input.amount,
            requestId: input.requestId,
          },
          target: "writing",
        }),
      },
    },
    writing: {
      invoke: {
        input: ({ context }) => context,
        onDone: { target: "idle" },
        src: "write",
      },
      on: { CANCEL: {} },
      tags: ["busy"],
    },
  },
});

const Schedule = Schema.Struct({
  amount: Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 1 })),
  hot: Schema.Int.check(Schema.isBetween({ maximum: 2, minimum: 0 })),
  postBeforeTell: Schema.Boolean,
  reverse: Schema.Boolean,
});

const keyClaim = (key: string) => claimKey("review", key);

const settleQueueing = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

const run = (schedule: typeof Schedule.Type) =>
  Effect.gen(function* runSchedule() {
    expectWarnings(/closing the mailroom took longer than 30 seconds/u);
    const scope = yield* Scope.Scope;
    const claims = yield* WriterClaims;
    const commitEntered = yield* Latch.make();
    const commitRelease = yield* Latch.make();
    const callbackEntered = yield* Latch.make();
    const callbackRelease = yield* Latch.make();
    const afterDrain = yield* Latch.make();
    const handoverAsked = yield* Latch.make();
    const histories = new Map<string, number[]>();
    const live = new Set<string>();
    const replies: Exit.Exit<number, unknown>[] = [];
    const keys = [randomUUID(), randomUUID(), randomUUID()];

    const [hot, side, spare] = [0, 1, 2].map(
      (offset) => keys[(schedule.hot + offset) % 3]
    );

    assert.ok(hot && side && spare);

    const activate = Effect.gen(function* activate() {
      const lifetime = yield* Scope.fork(scope);

      const services = yield* Layer.buildWithScope(
        Mailroom.layer.pipe(
          Layer.provide(
            Layer.succeed(WriterClaims, {
              ...claims,
              requestHandover: (key) =>
                handoverAsked.open.pipe(
                  Effect.andThen(claims.requestHandover(key))
                ),
            })
          )
        ),
        lifetime
      );

      const mailroom = Context.get(services, Mailroom);
      const channel = yield* mailroom.channel<number, Declined>();

      const desk = Desk.of({
        reply: channel.reply,
        write: (key, amount) =>
          Effect.gen(function* commit() {
            assert.ok(live.has(key), "a write has a live scoped writer");
            const history = histories.get(key) ?? [];

            if (key === hot && history.length === 0) {
              yield* commitEntered.open;
              yield* commitRelease.await;
            }

            history.push(amount);
            histories.set(key, history);

            return history.reduce((sum, next) => sum + next, 0);
          }),
      });

      const office = yield* Context.get(services, KeyedActorFamily)
        .register({
          ...readersFor<typeof writer>(
            (snapshot) => snapshot.context.requestId,
            (snapshot) => snapshot.hasTag("busy")
          ),
          cancel: (requestId) => ({ requestId, type: "CANCEL" as const }),
          claim: keyClaim,
          hydrate: (key: string) =>
            Effect.gen(function* hydrate() {
              assert.ok(!live.has(key), "never two live writers for one key");
              live.add(key);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  live.delete(key);
                })
              );

              return yield* createEffectActor(writer, { input: { key } });
            }),
        })
        .pipe(Effect.provideService(Desk, desk));

      return {
        ask: (key: string, amount: number) =>
          office.ask(channel, key, event(amount)),
        channel,
        close: Scope.close(lifetime, Exit.void),
        mailroom,
        office,
      };
    });

    const first = yield* activate;
    const second = yield* activate;
    const [old, next] = schedule.reverse ? [second, first] : [first, second];
    const { amount, postBeforeTell } = schedule;
    yield* Scope.addFinalizer(old.mailroom.afterDrain, afterDrain.open);

    try {
      const firstAsk = yield* Effect.forkChild(old.ask(hot, amount), {
        startImmediately: true,
      });

      yield* commitEntered.await;

      const withdrawn = yield* Effect.forkChild(old.ask(hot, 9000), {
        startImmediately: true,
      });

      yield* settleQueueing;
      yield* Fiber.interrupt(withdrawn);
      assert.ok(Exit.hasInterrupts(yield* Fiber.await(withdrawn)));

      const tell = Effect.forkChild(
        old.office.tell(hot, event(100)(RequestIdSchema.make("tell"))),
        { startImmediately: true }
      );

      const post = old.office.post(old.channel, hot, event(10), (reply) =>
        Effect.gen(function* receiveReply() {
          yield* callbackEntered.open;
          yield* callbackRelease.await;
          replies.push(reply);
        })
      );

      const before = postBeforeTell ? undefined : yield* tell;
      yield* settleQueueing;
      const posted = yield* post;

      const waiter = yield* Effect.forkChild(posted.afterHandled, {
        startImmediately: true,
      });

      yield* Fiber.interrupt(waiter);
      assert.ok(Exit.hasInterrupts(yield* Fiber.await(waiter)));
      yield* settleQueueing;
      const told = before ?? (yield* tell);
      yield* settleQueueing;

      const last = yield* Effect.forkChild(old.ask(hot, 1000), {
        startImmediately: true,
      });

      assert.equal(yield* next.ask(side, amount), amount);
      const declined = yield* Effect.result(old.ask(spare, -amount));
      assert.ok(
        Result.isFailure(declined) && declined.failure instanceof Declined
      );
      assert.equal(yield* old.ask(spare, amount), amount);

      const start = yield* Clock.currentTimeMillis;

      const close = yield* Effect.forkChild(old.close, {
        startImmediately: true,
      });

      yield* old.mailroom.taking.pipe(
        Effect.repeat({ until: (taking) => !taking })
      );
      yield* TestClock.adjust(29_999);
      assert.equal(
        close.pollUnsafe(),
        undefined,
        "close still joined at 29,999 ms"
      );
      yield* TestClock.adjust(1);
      yield* Fiber.join(close);
      assert.equal(
        (yield* Clock.currentTimeMillis) - start,
        30_000,
        "close returns at 30,000 ms"
      );
      assert.equal(
        (yield* claims.holderOf(keyClaim(hot)))?.epoch,
        old.mailroom.epoch,
        "at cap incumbent still owns hot claim"
      );
      assert.equal(
        afterDrain.isOpen(),
        false,
        "close cap does not close afterDrain"
      );

      const successor = yield* Effect.forkChild(next.ask(hot, 10_000), {
        startImmediately: true,
      });

      yield* handoverAsked.await;
      assert.equal(
        (yield* claims.holderOf(keyClaim(hot)))?.epoch,
        old.mailroom.epoch
      );
      assert.equal(
        successor.pollUnsafe(),
        undefined,
        "handover waits for the incumbent's commit"
      );
      yield* commitRelease.open;
      yield* callbackEntered.await;
      assert.equal(yield* Fiber.join(firstAsk), amount);
      yield* Fiber.join(told);
      assert.equal(
        yield* Fiber.join(last),
        amount + 1110,
        "queued post and tell both precede the last ask"
      );
      assert.equal(yield* Fiber.join(successor), amount + 11_110);
      assert.equal(
        afterDrain.isOpen(),
        false,
        "root still owns unfinished posted callback"
      );
      yield* callbackRelease.open;
      yield* afterDrain.await;
      assert.deepEqual(
        replies,
        [Exit.succeed(amount + (postBeforeTell ? 10 : 110))],
        "post heard once before teardown"
      );
      assert.deepEqual(
        histories.get(hot),
        [amount, ...(postBeforeTell ? [10, 100] : [100, 10]), 1000, 10_000],
        "surviving hot-key operations commit in FIFO order across handover"
      );
      assert.equal(
        (yield* claims.holderOf(keyClaim(hot)))?.epoch,
        next.mailroom.epoch
      );
    } finally {
      yield* commitRelease.open;
      yield* callbackRelease.open;
    }

    return true;
  }).pipe(
    Effect.scoped,
    Effect.provide([writerCapabilities, TestClock.layer()])
  );

test("Mailroom schedules preserve FIFO, one writer and the close join cap", () =>
  runPromise(
    Effect.gen(function* cases() {
      yield* run({ amount: 1, hot: 0, postBeforeTell: true, reverse: false });
      yield* check(Arbitrary.schema(Schedule), run, {
        runs: 12,
        seed: process.env.DIRECTORATE_SCHEDULE_SEED ?? 0x4a_23,
      });
    })
  ));
