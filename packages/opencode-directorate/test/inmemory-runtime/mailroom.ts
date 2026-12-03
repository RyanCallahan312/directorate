// The Mailroom over a toy pumpable machine: typed answers on success and failure, a busy actor asked again, a stopped
// actor rehydrated once, cooperative cancel around an uninterruptible commit, FIFO per key, deadlines on the test clock,
// demand handover between two activations sharing Claims, close fencing and draining, and dead-letter telemetry.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  createEffectActor,
  createEffectLogic,
  setupEffect,
} from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import {
  Cause,
  Context,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Ref,
  Result,
  Schema,
  Scope,
  Stream,
} from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { ActivationIdSchema } from "../../src/platform/activation-id.ts";
import {
  claimKey,
  reviewClaim,
  WriterClaims,
} from "../../src/platform/claims.ts";
import type { ClaimKey } from "../../src/platform/claims.ts";
import {
  asHook,
  beforeHookDeadline,
  HOOK_DEADLINE,
  HookDeadlinePassed,
  pastHookDeadline,
} from "../../src/platform/hook-deadline.ts";
import {
  AskTimedOut,
  ClaimContested,
  inspection,
  KeyedActorFamily,
  Mailroom,
  MailroomTelemetry,
} from "../../src/platform/mailroom.ts";
import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import type { Channel } from "../../src/platform/reply-channel.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import {
  assertNoDeadLetters,
  drained,
  recordTrace,
  rootSteps,
} from "../actors.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";
import { readersFor } from "../machine-protocol/family-readers.ts";
import {
  processClaims,
  useProcessClaims,
  writerCapabilities,
} from "../process-claims.ts";
import { wallSleep } from "../wall-sleep.ts";

afterEach(verifyLogs);

/** The toy's refusal: an ADD asked to fail. */
class Refused extends Data.TaggedError("Refused")<{ readonly n: number }> {}

/** What the toy's work reaches: its activation's reply channel, the test's gate, and the store it commits to. */
class Desk extends Context.Service<
  Desk,
  {
    readonly commit: (key: string, total: number) => Effect.Effect<void>;
    readonly flush: (key: string) => Effect.Effect<void>;
    readonly gate: Effect.Effect<void>;
    /** Passed after the answer, still inside the commit: the actor stays busy while it is held. */
    readonly linger?: Effect.Effect<void>;
    readonly reply: Channel<number, Refused>["reply"];
  }
>()("test/Desk") {}

const AddInput = Schema.Struct({
  fail: Schema.Boolean,
  key: Schema.String,
  n: Schema.Finite,
  requestId: RequestIdSchema,
  total: Schema.Finite,
});

/** The toy's one command: passes the gate, commits its total, answers, and lingers, all uninterruptibly. */
const work = createEffectLogic({
  effect: ({ input }) =>
    Desk.use((desk) =>
      Effect.uninterruptible(
        Effect.gen(function* commit() {
          yield* desk.gate;
          const total = input.fail ? input.total : input.total + input.n;
          yield* desk.commit(input.key, total);
          yield* desk.reply(
            input.requestId,
            input.fail
              ? Exit.fail(new Refused({ n: input.n }))
              : Exit.succeed(total)
          );
          yield* desk.linger ?? Effect.void;

          return total;
        })
      )
    ),
  schemas: { input: AddInput },
});

/** Busy without a command, as a timer the machine set for itself would be. */
const pause = createEffectLogic({ effect: Desk.use((desk) => desk.gate) });

/** What a toy told it is being stopped finishes first: it records that it flushed. */
const flushing = createEffectLogic({
  effect: ({ input }) => Desk.use((desk) => desk.flush(input.key)),
  schemas: { input: Schema.Struct({ key: Schema.String }) },
});

const NONE = RequestIdSchema.make("none");

const toy = setupEffect({
  actors: { flushing, pause, work },
  schemas: {
    events: {
      ADD: Schema.Struct({
        fail: Schema.Boolean,
        n: Schema.Finite,
        requestId: RequestIdSchema,
      }),
      CRASH: Schema.Struct({}),
      PAUSE: Schema.Struct({}),
      STOP: Schema.Struct({}),
      YIELD: Schema.Struct({}),
      cancel: Schema.Struct({ requestId: RequestIdSchema }),
    },
    input: Schema.Struct({ key: Schema.String, total: Schema.Finite }),
    // Only the machine raises it: sent from outside, it is a dead letter.
    internalEvents: { TICK: Schema.Struct({}) },
  },
}).createMachine({
  context: ({ input }) => ({
    accepted: NONE,
    cancelled: [NONE].slice(1),
    fail: false,
    key: input.key,
    n: 0,
    total: input.total,
  }),
  initial: "idle",
  states: {
    idle: {
      on: {
        ADD: ({ context, event }) => ({
          context: {
            ...context,
            accepted: event.requestId,
            fail: event.fail,
            n: event.n,
          },
          target: "working",
        }),
        CRASH: () => {
          throw new Error("writer fault");
        },
        PAUSE: { target: "pausing" },
        STOP: { target: "stopped" },
        TICK: { target: "idle" },
        YIELD: { target: "yielding" },
      },
    },
    pausing: {
      invoke: { onDone: { target: "idle" }, src: "pause" },
      tags: ["busy"],
    },
    stopped: { type: "final" },
    working: {
      invoke: {
        input: ({ context }) => ({
          fail: context.fail,
          key: context.key,
          n: context.n,
          requestId: context.accepted,
          total: context.total,
        }),
        onDone: ({ context, event }) => ({
          context: { ...context, total: event.output },
          target: "idle",
        }),
        onError: { target: "idle" },
        src: "work",
      },
      // The cancellation latch: the commit in flight is never abandoned.
      on: {
        cancel: ({ context, event }) => ({
          context: {
            ...context,
            cancelled: [...context.cancelled, event.requestId],
          },
        }),
      },
      tags: ["busy"],
    },
    // Told it is being stopped, it finishes what it queued, then ends.
    yielding: {
      invoke: {
        input: ({ context }) => ({ key: context.key }),
        onDone: { target: "stopped" },
        src: "flushing",
      },
    },
  },
});

let unique = 0;

const freshSeal = () =>
  SealIdSchema.make(
    `directorate-20260202000000-${(unique += 1).toString(16).padStart(6, "0")}`
  );

/** A one-shot gate: `entered` once something waits at it, `release` lets it through. */
const makeGate = Effect.gen(function* makeGate() {
  const held = yield* Ref.make(
    Option.none<{
      readonly entered: Deferred.Deferred<true>;
      readonly release: Deferred.Deferred<true>;
    }>()
  );

  return {
    /** Holds the next pass at the gate. */
    hold: Effect.gen(function* hold() {
      const gate = {
        entered: yield* Deferred.make<true>(),
        release: yield* Deferred.make<true>(),
      };

      yield* Ref.set(held, Option.some(gate));

      return {
        entered: Deferred.await(gate.entered),
        isEntered: () => Deferred.isDoneUnsafe(gate.entered),
        release: Deferred.succeed(gate.release, true),
      };
    }),
    pass: Ref.getAndSet(held, Option.none()).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (gate) =>
            Deferred.succeed(gate.entered, true).pipe(
              Effect.andThen(Deferred.await(gate.release))
            ),
        })
      )
    ),
  };
});

/**
 * State the activations share: the "disk" the toy commits to, how often each key hydrated, how many toys run at once
 * (and the most that ever did), and the test's gates: one for commits, one for hydrations.
 */
const makeWorld = Effect.gen(function* makeWorld() {
  const committing = yield* makeGate;
  const hydrating = yield* makeGate;
  const lingering = yield* makeGate;
  const flushingGate = yield* makeGate;
  const finalizing = yield* makeGate;

  return {
    actors: Array.of<EffectActor<typeof toy>>(),
    disk: new Map<string, number>(),
    /** The keys whose toy flushed before it stopped. */
    flushed: Array.of<string>(),
    /** Holds the next commit (or pause) at the gate: `entered` once it waits there, `release` lets it through. */
    hold: committing.hold,
    holdClose: finalizing.hold,
    holdFinalizer: finalizing.hold,
    /** Holds the next flush of a toy told it is being stopped, before it records it. */
    holdFlush: flushingGate.hold,
    /** Holds the next hydration before it creates its actor. */
    holdHydration: hydrating.hold,
    /** Holds the next command after it answered, its actor still busy. */
    holdLinger: lingering.hold,
    hydrations: new Map<string, number>(),
    passFinalizer: finalizing.pass,
    passFlush: flushingGate.pass,
    passGate: committing.pass,
    passHydration: hydrating.pass,
    passLinger: lingering.pass,
    writers: { live: 0, peak: 0 },
  };
});

type World = Effect.Success<typeof makeWorld>;

/**
 * One activation: its Mailroom (sharing the process-wide Claims), a reply channel whose asks wait at most `deadline` (a
 * tool's by default), and an Office of toys.
 */
const activate = (
  world: World,
  deadline?: Duration.Input,
  capabilities = writerCapabilities
) =>
  Effect.gen(function* activation() {
    const scope = yield* Scope.make();

    const services = yield* Layer.buildWithScope(
      Mailroom.layer.pipe(Layer.provide(capabilities)),
      scope
    );

    const mailroom = Context.get(services, Mailroom);
    const telemetry = Context.get(services, MailroomTelemetry);
    const adds = yield* mailroom.channel<number, Refused>(deadline);

    const desk = Desk.of({
      commit: (key, total) =>
        Effect.sync(() => {
          world.disk.set(key, total);
        }),
      flush: (key) =>
        world.passFlush.pipe(
          Effect.andThen(
            Effect.sync(() => {
              world.flushed.push(key);
            })
          )
        ),
      gate: world.passGate,
      linger: world.passLinger,
      reply: adds.reply,
    });

    const family = Context.get(services, KeyedActorFamily);

    const register = (claim: (key: SealId) => ClaimKey) =>
      family
        .register({
          ...readersFor<typeof toy>(
            (snapshot) => snapshot.context.accepted,
            (snapshot) => snapshot.hasTag("busy")
          ),
          cancel: (requestId) => ({ requestId, type: "cancel" as const }),
          claim,
          hydrate: (key: SealId) =>
            Effect.gen(function* hydrate() {
              world.hydrations.set(key, (world.hydrations.get(key) ?? 0) + 1);
              yield* world.passHydration;

              const actor = yield* createEffectActor(toy, {
                input: { key, total: world.disk.get(key) ?? 0 },
              });

              world.actors.push(actor);
              world.writers.live += 1;
              world.writers.peak = Math.max(
                world.writers.peak,
                world.writers.live
              );
              yield* Effect.addFinalizer(() =>
                world.passFinalizer.pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      world.writers.live -= 1;
                    })
                  )
                )
              );

              return actor;
            }),
          yielding: () => ({ type: "YIELD" as const }),
        })
        .pipe(Effect.provideService(Desk, desk));

    const office = yield* register(reviewClaim);

    const add = (key: SealId, n: number, fail = false) =>
      office.ask(adds, key, (requestId) => ({
        fail,
        n,
        requestId,
        type: "ADD",
      }));

    return {
      add,
      adds,
      close: Scope.close(scope, Exit.void),
      family,
      mailroom,
      office,
      /** Runs `effect` with this activation's Mailroom, as its tools would. */
      provide: <A, E>(
        effect: Effect.Effect<A, E, Mailroom | MailroomTelemetry>
      ) => Effect.provideContext(effect, services),
      register,
      telemetry,
    };
  });

const scenario = <A, E>(
  body: (world: World) => Effect.Effect<A, E, Scope.Scope>
) => runPromise(makeWorld.pipe(Effect.flatMap(body), Effect.scoped));

/** Who holds `key`'s review claim now, if anyone. */
const holderOf = (key: SealId) =>
  useProcessClaims((claims) => claims.holderOf(reviewClaim(key))).pipe(
    Effect.provide(writerCapabilities)
  );

/** Lets the fibers a handover wakes, in this runtime and the holder's, run as far as they can. */
const flush = Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));

test("reply channels isolate requests, preserve first exits, and forget only their own entry", () =>
  scenario((world) =>
    Effect.gen(function* replies() {
      const { adds, mailroom } = yield* Effect.acquireRelease(
        activate(world),
        (activation) => activation.close
      );

      const other = yield* mailroom.channel<number, Refused>();
      const shared = RequestIdSchema.make("shared");
      const dropped = RequestIdSchema.make("dropped");
      const retained = RequestIdSchema.make("retained");
      const success = Exit.succeed(2);
      const failure = Exit.fail(new Refused({ n: 7 }));

      const first = yield* adds.open(shared);
      const second = yield* other.open(shared);
      const forgotten = yield* adds.open(dropped);
      const sibling = yield* adds.open(retained);

      assert.equal(yield* adds.reply(shared, success), true, "first reply");
      assert.equal(
        yield* adds.reply(shared, failure),
        false,
        "duplicate reply"
      );
      const completed = yield* Deferred.poll(first);
      assert.ok(Option.isSome(completed));
      assert.equal(yield* completed.value, success, "exact first success Exit");

      yield* adds.forget(shared);
      yield* adds.forget(dropped);
      assert.equal(yield* adds.reply(shared, failure), false, "late duplicate");
      assert.equal(
        yield* adds.reply(dropped, success),
        false,
        "late first reply"
      );
      assert.ok(
        Option.isNone(yield* Deferred.poll(forgotten)),
        "forget does not complete the Deferred"
      );

      assert.equal(yield* adds.reply(retained, success), true, "other request");
      assert.ok(yield* Deferred.isDone(sibling));
      assert.equal(yield* other.reply(shared, failure), true, "other channel");
      const refused = yield* Deferred.poll(second);
      assert.ok(Option.isSome(refused));
      assert.equal(yield* refused.value, failure, "exact first failure Exit");
    })
  ));

test("ask answers with the command's typed success or failure, after the actor admitted it", () =>
  scenario((world) =>
    Effect.gen(function* typed() {
      const a = yield* activate(world);
      const key = freshSeal();

      assert.equal(yield* a.add(key, 2), 2);
      assert.equal(yield* a.add(key, 3), 5);

      const refused = yield* a.add(key, 7, true).pipe(Effect.flip);

      assert.ok(refused instanceof Refused);
      assert.equal(refused.n, 7);
      assert.equal(world.disk.get(key), 5);
      assert.equal(world.hydrations.get(key), 1, "one actor serves the key");

      const peeked = yield* a.office.peekWith(
        key,
        (snapshot) => snapshot.context.total
      );

      assert.ok(Option.isSome(peeked));
      assert.equal(peeked.value, 5);
      yield* a.provide(assertNoDeadLetters);
      yield* a.close;
    })
  ));

test("a command that meets a busy actor waits for it and is offered again", () =>
  scenario((world) =>
    Effect.gen(function* busy() {
      const a = yield* activate(world);
      const key = freshSeal();
      yield* a.add(key, 1);

      const actor = world.actors.at(-1);
      assert.ok(actor);
      const steps = yield* recordTrace(actor);

      // The actor sets itself busy, as a timer would; the next command arrives while it is.
      const gate = yield* world.hold;
      yield* a.office.tell(key, { type: "PAUSE" });
      yield* gate.entered;

      const asked = yield* Effect.forkChild(a.add(key, 1));

      // The command reaches the busy actor before it is idle again.
      yield* Effect.yieldNow.pipe(
        Effect.repeat({
          until: () => rootSteps(steps).includes('ADD → "pausing"'),
        })
      );
      yield* gate.release;

      assert.equal(yield* Fiber.join(asked), 2);
      yield* drained;
      // Offered while the actor was busy, ignored, then offered again once it was idle.
      assert.deepEqual(rootSteps(steps), [
        'PAUSE → "pausing"',
        'ADD → "pausing"',
        'xstate.done.actor → "idle"',
        'ADD → "working"',
        'xstate.done.actor → "idle"',
      ]);
      yield* a.close;
    })
  ));

test("an actor that stopped before admitting a command is rehydrated once; one that stops after admitting it fails the ask", () =>
  scenario((world) =>
    Effect.gen(function* stopped() {
      const a = yield* activate(world);
      const key = freshSeal();
      yield* a.add(key, 4);
      world.actors.at(-1)?.stop();

      assert.equal(yield* a.add(key, 1), 5, "rehydrated from the store");
      assert.equal(world.hydrations.get(key), 2);

      const gate = yield* world.hold;
      const asked = yield* Effect.forkChild(a.add(key, 10));
      yield* gate.entered;
      world.actors.at(-1)?.stop();

      // Admission is not the answer: an actor that stopped after admitting the command ends the ask at once.
      const ended = yield* Effect.raceFirst(
        Fiber.await(asked).pipe(Effect.asSome),
        wallSleep(2000).pipe(Effect.as(Option.none()))
      );

      assert.ok(
        Option.isSome(ended),
        "the ask ended when its actor stopped, though it never answered"
      );

      const failure = yield* Fiber.join(asked).pipe(Effect.flip);

      assert.equal(failure._tag, "WriterStopped");
      // The commit it admitted still finishes; the next command reads what it wrote.
      yield* gate.release;
      assert.equal(yield* a.add(key, 0), 15);
      yield* a.close;
    })
  ));

test("interrupting the caller cancels its command cooperatively: the uninterruptible commit finishes before the next command", () =>
  scenario((world) =>
    Effect.gen(function* cancelled() {
      const a = yield* activate(world);
      const key = freshSeal();
      const gate = yield* world.hold;
      const asked = yield* Effect.forkChild(a.add(key, 3));
      yield* gate.entered;

      const interrupting = yield* Effect.forkChild(Fiber.interrupt(asked));
      const next = yield* Effect.forkChild(a.add(key, 1));

      const latched = yield* a.office.observe(key).pipe(
        Stream.filter((snapshot) => snapshot.context.cancelled.length > 0),
        Stream.runHead
      );

      assert.ok(Option.isSome(latched));
      assert.ok(
        latched.value.matches("working"),
        "the commit is not abandoned"
      );
      yield* gate.release;
      yield* Fiber.join(interrupting);

      assert.ok(Exit.hasInterrupts(yield* Fiber.await(asked)));
      assert.equal(
        yield* Fiber.join(next),
        4,
        "the cancelled commit landed first"
      );
      assert.equal(world.disk.get(key), 4);
      yield* a.close;
    })
  ));

test("commands on one key run one at a time, in the order they were asked", () =>
  scenario((world) =>
    Effect.gen(function* fifo() {
      const a = yield* activate(world);
      const key = freshSeal();
      const order: number[] = [];
      const gate = yield* world.hold;

      const ask = (n: number) =>
        a.add(key, n).pipe(Effect.tap(() => Effect.sync(() => order.push(n))));

      const first = yield* Effect.forkChild(ask(1));
      yield* gate.entered;
      const second = yield* Effect.forkChild(ask(10));
      yield* Effect.yieldNow;
      const third = yield* Effect.forkChild(ask(100));
      yield* Effect.yieldNow;
      yield* gate.release;

      const totals = yield* Fiber.joinAll([first, second, third]);

      assert.deepEqual(totals, [1, 11, 111]);
      assert.deepEqual(order, [1, 10, 100]);
      yield* a.close;
    })
  ));

test("a command not answered within its channel's deadline times out and is cancelled", () =>
  scenario((world) =>
    Effect.gen(function* deadline() {
      const a = yield* activate(world);
      const key = freshSeal();
      const quick = yield* a.mailroom.channel<number, Refused>("1 second");
      const gate = yield* world.hold;

      const asked = yield* Effect.forkChild(
        a.office.ask(quick, key, (requestId) => ({
          fail: false,
          n: 1,
          requestId,
          type: "ADD",
        }))
      );

      yield* gate.entered;
      yield* TestClock.adjust("1 second");

      const latched = yield* a.office.observe(key).pipe(
        Stream.filter((snapshot) => snapshot.context.cancelled.length > 0),
        Stream.runHead
      );

      assert.ok(Option.isSome(latched));
      yield* gate.release;

      const failure = yield* Fiber.join(asked).pipe(Effect.flip);

      assert.equal(failure._tag, "AskTimedOut");
      yield* a.close;
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("demand handover: another activation asks the holder to step down, then rehydrates the key from the store", () =>
  scenario((world) =>
    Effect.gen(function* handover() {
      const a = yield* activate(world);
      const b = yield* activate(world);
      const key = freshSeal();

      yield* a.add(key, 2);

      // A's command in flight finishes before it hands the key over.
      const gate = yield* world.hold;
      const closing = yield* world.holdFinalizer;
      const inFlight = yield* Effect.forkChild(a.add(key, 3));
      yield* gate.entered;
      const demanded = yield* Effect.forkChild(b.add(key, 10));
      yield* Effect.yieldNow;
      yield* gate.release;
      yield* closing.entered;

      const incumbent = yield* useProcessClaims((claims) =>
        claims.holderOf(reviewClaim(key))
      ).pipe(Effect.provide(writerCapabilities));

      assert.equal(
        incumbent?.epoch,
        a.mailroom.epoch,
        "foreign successor cannot cross scope close"
      );
      assert.equal(world.hydrations.get(key), 1);
      yield* closing.release;

      assert.equal(yield* Fiber.join(inFlight), 5);
      assert.equal(yield* Fiber.join(demanded), 15);
      assert.equal(world.hydrations.get(key), 2);
      assert.ok(
        Option.isNone(yield* a.office.peekWith(key, () => true)),
        "A let it go"
      );
      assert.ok(Option.isSome(yield* b.office.peekWith(key, () => true)));

      const holder = yield* useProcessClaims((claims) =>
        claims.holderOf(reviewClaim(key))
      ).pipe(Effect.provide(writerCapabilities));

      assert.equal(holder?.epoch, b.mailroom.epoch);

      // And back.
      assert.equal(yield* a.add(key, 100), 115);
      assert.equal(world.hydrations.get(key), 3);
      yield* a.close;
      yield* b.close;
    })
  ));

test("the handover marker preserves preceding FIFO work and moves only the surviving tail to a fresh writer", () =>
  scenario((world) =>
    Effect.gen(function* queuedHandover() {
      const a = yield* activate(world);
      const key = freshSeal();
      const claim = reviewClaim(key);

      const claims = yield* processClaims.pipe(
        Effect.provide(writerCapabilities)
      );

      const incumbent = yield* world.hold;
      const flushGate = yield* world.holdFlush;
      const closing = yield* world.holdFinalizer;
      const first = yield* Effect.forkChild(a.add(key, 1));
      yield* incumbent.entered;

      const holder = yield* claims.holderOf(claim);
      assert.equal(holder?.epoch, a.mailroom.epoch);

      const before = yield* Effect.forkChild(a.add(key, 2));
      const cancelled = yield* Effect.forkChild(a.add(key, 100));
      yield* flush;
      const handover = yield* Effect.forkChild(claims.yield(claim));
      yield* flush;
      const after = yield* Effect.forkChild(a.add(key, 4));
      yield* flush;

      const evict = yield* Effect.forkChild(a.office.evict(key), {
        startImmediately: true,
      });

      yield* Fiber.interrupt(cancelled);

      const heard: { free: boolean; live: number }[] = [];
      const runSync = Effect.runSyncWith(yield* Effect.context<never>());

      const unsubscribe = yield* claims.subscribe(claim, () => {
        heard.push({
          free: runSync(claims.holderOf(claim)) === undefined,
          live: world.writers.live,
        });
      });

      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* incumbent.release;
      yield* flush;
      assert.equal(
        flushGate.isEntered(),
        true,
        "handover at the head starts the flush"
      );
      assert.equal(yield* Fiber.join(first), 1);
      assert.notEqual(
        before.pollUnsafe(),
        undefined,
        "the earlier ask precedes both lifecycle markers"
      );
      assert.equal(yield* Fiber.join(before), 3);
      assert.equal(world.disk.get(key), 3, "tail has not run during flush");
      assert.equal(world.hydrations.get(key), 1);
      assert.deepEqual(yield* claims.holderOf(claim), holder);
      assert.deepEqual(heard, []);

      yield* flushGate.release;
      yield* flush;
      assert.equal(
        closing.isEntered(),
        true,
        "flushed writer entered its resource finalizer"
      );
      assert.deepEqual(world.flushed, [key]);
      assert.deepEqual(
        yield* claims.holderOf(claim),
        holder,
        "scope still owns claim"
      );
      assert.equal(world.hydrations.get(key), 1);
      assert.deepEqual(heard, []);

      yield* closing.release;
      yield* Fiber.join(handover);
      yield* Fiber.join(evict);
      assert.deepEqual(
        yield* Effect.result(Fiber.join(after)),
        Result.succeed(7),
        "tail resumed from the incumbent's committed total"
      );
      assert.equal(world.disk.get(key), 7, "cancelled command never committed");
      assert.equal(world.hydrations.get(key), 2);
      const successor = yield* claims.holderOf(claim);
      assert.equal(successor?.epoch, a.mailroom.epoch);
      assert.notEqual(successor?.holder, holder?.holder);
      assert.deepEqual(heard, [{ free: true, live: 0 }]);
      yield* a.close;
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("an idle writer END releases custody without a subsequent command or close", () =>
  scenario((world) =>
    Effect.gen(function* end() {
      const a = yield* activate(world);
      const key = freshSeal();
      assert.equal(yield* a.add(key, 2), 2);
      yield* flush;
      const writer = world.actors.at(-1);
      assert.ok(writer);
      assert.equal((yield* holderOf(key))?.epoch, a.mailroom.epoch);

      writer.send({ type: "STOP" });
      yield* flush;
      assert.equal(
        yield* holderOf(key),
        undefined,
        "END alone released the claim"
      );
      assert.equal(world.writers.live, 0);
      assert.equal(yield* a.add(key, 4), 6);
      assert.equal(world.hydrations.get(key), 2);
      yield* a.close;
    })
  ));

const bindingKey = (seal: SealId) => claimKey("binding", seal);

test("closing an activation fences new commands and drains both families before releasing their claims", () =>
  scenario((world) =>
    Effect.gen(function* closing() {
      const a = yield* activate(world);
      const key = freshSeal();
      const other = freshSeal();
      const binding = yield* a.register(bindingKey);

      const claims = yield* processClaims.pipe(
        Effect.provide(writerCapabilities)
      );

      const reviewGate = yield* world.hold;
      const review = yield* Effect.forkChild(a.add(key, 7));
      yield* reviewGate.entered;

      const bindingGate = yield* world.hold;

      const bound = yield* Effect.forkChild(
        binding.ask(a.adds, other, (requestId) => ({
          fail: false,
          n: 11,
          requestId,
          type: "ADD",
        }))
      );

      yield* bindingGate.entered;

      yield* Effect.gen(function* checkDrain() {
        const reviewClaimBefore = yield* claims.holderOf(reviewClaim(key));
        const bindingClaimBefore = yield* claims.holderOf(bindingKey(other));
        assert.equal(reviewClaimBefore?.epoch, a.mailroom.epoch);
        assert.equal(bindingClaimBefore?.epoch, a.mailroom.epoch);

        const closed = yield* Effect.forkChild(a.close, {
          startImmediately: true,
        });

        yield* flush;
        const refused = yield* a.add(freshSeal(), 1).pipe(Effect.flip);
        assert.ok(Predicate.isTagged(refused, "MailroomClosed"));
        assert.equal(
          (yield* claims.holderOf(reviewClaim(key)))?.holder,
          reviewClaimBefore?.holder,
          "held review keeps its claim after fence"
        );
        assert.equal(
          (yield* claims.holderOf(bindingKey(other)))?.holder,
          bindingClaimBefore?.holder,
          "held binding keeps its claim after fence"
        );
        assert.equal(
          closed.pollUnsafe(),
          undefined,
          "close waits for the held writers"
        );

        yield* reviewGate.release;
        assert.equal(yield* Fiber.join(review), 7);
        yield* flush;
        assert.equal(world.disk.get(key), 7);
        assert.equal(
          yield* claims.holderOf(reviewClaim(key)),
          undefined,
          "review releases after its commit"
        );
        assert.equal(world.disk.has(other), false, "binding commit still held");
        assert.equal(
          (yield* claims.holderOf(bindingKey(other)))?.holder,
          bindingClaimBefore?.holder,
          "binding still holds the same claim"
        );
        assert.equal(
          closed.pollUnsafe(),
          undefined,
          "close waits for binding too"
        );

        yield* bindingGate.release;
        yield* flush;
        assert.deepEqual(
          world.flushed,
          [key, other],
          "both families drained their writers"
        );
        assert.equal(yield* Fiber.join(bound), 11);
        yield* Fiber.join(closed);
        assert.equal(world.disk.get(other), 11);
        assert.equal(yield* claims.holderOf(bindingKey(other)), undefined);
        assert.ok(
          world.actors.every((actor) => actor.getSnapshot().status !== "active")
        );
      }).pipe(
        Effect.ensuring(
          reviewGate.release.pipe(Effect.andThen(bindingGate.release))
        )
      );
    })
  ));

test("an event no actor could take is counted and logged as a dead letter", () => {
  expectWarnings(/dead letter TICK \(internalEvent\)/u);

  return scenario((world) =>
    Effect.gen(function* deadLetter() {
      const a = yield* activate(world);
      const key = freshSeal();
      yield* a.add(key, 1);

      yield* a.office.tell(key, { type: "TICK" });
      yield* drained;

      assert.equal(yield* a.telemetry.deadLetters, 1);
      yield* a.close;
    })
  );
});

test("the nested hook wait shares the outer cutoff and only a typed cut warns and falls back", () => {
  expectWarnings(
    /the second wait did not answer within the hook's 10s: proceed without it/u
  );

  return runPromise(
    Effect.gen(function* sharedHook() {
      const fallback = pastHookDeadline("safe", "proceed without it");
      const nested = yield* Deferred.make<true>();

      const observed = yield* Ref.make<Option.Option<HookDeadlinePassed>>(
        Option.none()
      );

      const hook = yield* asHook(
        Effect.gen(function* outer() {
          yield* Effect.sleep("6 seconds").pipe(
            beforeHookDeadline("the first wait")
          );

          return yield* asHook(
            Deferred.succeed(nested, true).pipe(
              Effect.andThen(Effect.never),
              beforeHookDeadline("the second wait"),
              Effect.tapError((error) => Ref.set(observed, Option.some(error))),
              fallback
            )
          );
        })
      ).pipe(Effect.forkChild);

      yield* TestClock.adjust("6 seconds");
      assert.ok(yield* Deferred.isDone(nested), "the first wait has finished");
      yield* TestClock.adjust(3999);
      assert.equal(
        hook.pollUnsafe(),
        undefined,
        "the nested wait is still pending"
      );
      yield* TestClock.adjust(1);
      assert.deepEqual(
        hook.pollUnsafe(),
        Exit.succeed("safe"),
        "the outer cutoff has not moved"
      );
      assert.deepEqual(
        yield* Ref.get(observed),
        Option.some(new HookDeadlinePassed({ waited: "the second wait" }))
      );

      const refused = new Refused({ n: 4 });

      const failure = yield* asHook(
        Effect.fail(refused).pipe(
          beforeHookDeadline("the refused wait"),
          fallback,
          Effect.result
        )
      );

      assert.ok(
        Result.isFailure(failure),
        "a normal failure is not a safe fallback"
      );
      assert.equal(failure.failure, refused);
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("a configured hook command and a default command spend different budgets in the same FIFO", () =>
  scenario((world) =>
    asHook(
      Effect.gen(function* channelBudgets() {
        const a = yield* activate(world);
        const key = freshSeal();
        const hooks = yield* a.mailroom.channel<number, Refused>(HOOK_DEADLINE);
        assert.equal(yield* a.add(key, 1), 1);
        const held = yield* world.hold;
        assert.equal(yield* a.office.direct(key, { type: "PAUSE" }), true);
        yield* held.entered;
        yield* TestClock.adjust("6 seconds");

        const ordinary = yield* a
          .add(key, 10)
          .pipe(Effect.result, Effect.forkChild);

        const hook = yield* a.office
          .ask(hooks, key, (requestId) => ({
            fail: false,
            n: 100,
            requestId,
            type: "ADD",
          }))
          .pipe(Effect.result, Effect.forkChild);

        yield* TestClock.adjust("4 seconds");
        const atOuterCap = [hook.pollUnsafe(), ordinary.pollUnsafe()];
        yield* TestClock.adjust(5999);
        const beforeHookCap = hook.pollUnsafe();
        yield* TestClock.adjust(1);
        const atHookCap = hook.pollUnsafe();
        yield* TestClock.adjust(109_999);
        const beforeToolCap = ordinary.pollUnsafe();
        yield* TestClock.adjust(1);
        const atToolCap = ordinary.pollUnsafe();

        yield* held.release;
        yield* a.close;

        assert.deepEqual(
          atOuterCap,
          [undefined, undefined],
          "neither channel borrowed the outer hook's cutoff"
        );
        assert.equal(
          beforeHookCap,
          undefined,
          "the hook command did not cut early"
        );
        assert.ok(
          atHookCap && Exit.isSuccess(atHookCap),
          "the hook command answered at 10 seconds"
        );
        assert.ok(
          Result.isFailure(atHookCap.value) &&
            Schema.is(AskTimedOut)(atHookCap.value.failure),
          "the hook command timed out at 10 seconds"
        );
        assert.equal(
          beforeToolCap,
          undefined,
          "the default command did not use the hook cap"
        );
        assert.ok(
          atToolCap && Exit.isSuccess(atToolCap),
          "the default command answered at 120 seconds"
        );
        assert.ok(
          Result.isFailure(atToolCap.value) &&
            Schema.is(AskTimedOut)(atToolCap.value.failure)
        );
        assert.equal(
          world.disk.get(key),
          1,
          "neither expired command wrote later"
        );
      })
    ).pipe(Effect.provide(TestClock.layer()))
  ));

test("an idle empty Pump is quiescent when the aggregate errors before claim release", () =>
  scenario((world) =>
    Effect.gen(function* quietWithoutWriter() {
      const a = yield* activate(world);
      const key = freshSeal();
      assert.equal(yield* a.add(key, 1), 1);
      yield* flush;
      const [writer] = world.actors;
      assert.ok(writer);
      const holder = yield* holderOf(key);
      assert.equal(holder?.epoch, a.mailroom.epoch);
      const probe = inspection().settled.get(a.mailroom.epoch);
      assert.ok(probe);
      const run = Effect.runSyncWith(yield* Effect.context<never>());

      const atError =
        yield* Deferred.make<
          readonly [boolean, Effect.Success<ReturnType<typeof holderOf>>]
        >();

      const subscription = writer.subscribe({
        error: () =>
          Deferred.doneUnsafe(
            atError,
            Exit.succeed([probe(), run(holderOf(key))])
          ),
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => subscription.unsubscribe())
      );
      writer.send({ type: "CRASH" });
      const [quiet, stillHeld] = yield* Deferred.await(atError);
      assert.equal(quiet, true, "no live writer is quiet");
      assert.deepEqual(stillHeld, holder, "quiet is not claim release");
      yield* a.close;
    })
  ));

test("ordinary asks on two keys spend their 120-second deadline in the queue", () =>
  scenario((world) =>
    Effect.gen(function* queueDeadline() {
      const a = yield* activate(world);

      const occupy = (key: SealId) =>
        Effect.gen(function* occupyWriter() {
          assert.equal(yield* a.add(key, 1), 1);
          const gate = yield* world.hold;
          yield* Effect.addFinalizer(() => gate.release);
          assert.equal(yield* a.office.direct(key, { type: "PAUSE" }), true);
          yield* gate.entered;

          return gate;
        });

      const first = freshSeal();
      const second = freshSeal();
      const left = yield* occupy(first);
      const right = yield* occupy(second);
      const claims = [yield* holderOf(first), yield* holderOf(second)];
      assert.ok(claims.every((claim) => claim?.epoch === a.mailroom.epoch));

      const asks = [a.add(first, 100), a.add(second, 100)] as const;
      yield* TestClock.adjust("1 second");
      const one = yield* Effect.forkChild(Effect.flip(asks[0]));
      const two = yield* Effect.forkChild(Effect.flip(asks[1]));
      yield* flush;
      yield* TestClock.adjust(119_999);
      assert.equal(one.pollUnsafe(), undefined, "first still queued");
      assert.equal(two.pollUnsafe(), undefined, "second still queued");

      yield* TestClock.adjust(1);
      yield* flush;

      for (const [fiber, key] of [
        [one, first],
        [two, second],
      ] as const) {
        assert.ok(fiber.pollUnsafe(), "deadline checks the queued ask");
        const error = yield* Fiber.join(fiber);
        assert.ok(Predicate.isTagged(error, "AskTimedOut"));
        assert.equal(error.key, reviewClaim(key));
      }

      assert.deepEqual(
        [...world.disk],
        [
          [first, 1],
          [second, 1],
        ]
      );
      assert.deepEqual(
        [yield* holderOf(first), yield* holderOf(second)],
        claims
      );
      yield* left.release;
      yield* right.release;
      yield* flush;
      yield* a.close;
      assert.deepEqual(
        [...world.disk],
        [
          [first, 1],
          [second, 1],
        ]
      );
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("activation quiescence does not join an entered post callback", () =>
  scenario((world) =>
    Effect.gen(function* quietWhileCallbackRuns() {
      const a = yield* Effect.acquireRelease(
        activate(world),
        (activation) => activation.close
      );

      const key = freshSeal();
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      const posted = yield* a.office.post(
        a.adds,
        key,
        (requestId) => ({ fail: false, n: 1, requestId, type: "ADD" }),
        () =>
          Deferred.succeed(entered, true).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.asVoid
          )
      );

      yield* Effect.gen(function* whileCallbackRuns() {
        yield* Deferred.await(entered);
        yield* flush;
        const quiet = yield* a.mailroom.isQuiescent;

        const waiter = yield* Effect.forkChild(posted.afterHandled);
        yield* flush;
        assert.equal(quiet, true, "callback is not quiescence");
        assert.equal(
          waiter.pollUnsafe(),
          undefined,
          "callback still owns join"
        );
      }).pipe(Effect.ensuring(Deferred.succeed(release, true)));

      assert.equal(yield* posted.afterHandled, 1);
    })
  ));

test("the latest stand-down intent wins without restarting the writer's drain", () =>
  scenario((world) =>
    Effect.gen(function* latestIntent() {
      const a = yield* Effect.acquireRelease(
        activate(world),
        (activation) => activation.close
      );

      const key = freshSeal();
      yield* a.add(key, 1);

      const gate = yield* world.holdFlush;
      const first = yield* Effect.forkChild(a.mailroom.suspend);
      yield* gate.entered;
      yield* a.mailroom.resume;
      const latest = yield* Effect.forkChild(a.mailroom.suspend);
      yield* flush;
      yield* gate.release;
      yield* Fiber.join(first);
      yield* Fiber.join(latest);

      assert.equal(yield* a.mailroom.taking, false, "latest intent suspends");
      assert.deepEqual(world.flushed, [key], "one writer drain");
      assert.equal(yield* holderOf(key), undefined, "the drained claim went");
      yield* a.mailroom.resume;
      assert.equal(yield* a.add(key, 2), 3);
    })
  ));

test("an asker interrupted while the holder commits leaves the key with the holder until its actor has stopped; the next asker then hydrates the only successor", () =>
  scenario((world) =>
    Effect.gen(function* interruptedHandover() {
      const a = yield* activate(world);
      const b = yield* activate(world);
      const c = yield* activate(world);
      const key = freshSeal();
      yield* a.add(key, 2);

      const closing = yield* world.holdClose;
      const gate = yield* world.hold;
      const inFlight = yield* Effect.forkChild(a.add(key, 3));
      yield* gate.entered;

      // B asks for the key, waits for A to step down behind its commit, and is cancelled.
      const demanded = yield* Effect.forkChild(b.add(key, 10));
      yield* flush;
      yield* Fiber.interrupt(demanded);

      assert.equal(
        (yield* holderOf(key))?.epoch,
        a.mailroom.epoch,
        "A still holds the key: its commit is in flight"
      );

      const asked = yield* Effect.forkChild(c.add(key, 100));
      yield* flush;

      assert.equal((yield* holderOf(key))?.epoch, a.mailroom.epoch);
      assert.equal(world.hydrations.get(key), 1, "no successor hydrated yet");

      yield* gate.release;
      yield* closing.entered;

      const whileClosing = yield* holderOf(key);
      const hydrationsWhileClosing = world.hydrations.get(key);
      yield* closing.release;

      assert.equal(
        whileClosing?.epoch,
        a.mailroom.epoch,
        "the claim remains with A while its resource scope finalizer is held"
      );
      assert.equal(
        hydrationsWhileClosing,
        1,
        "scope close precedes successor hydration"
      );

      assert.equal(yield* Fiber.join(inFlight), 5);
      assert.equal(yield* Fiber.join(asked), 105, "C read what A committed");
      assert.equal(world.hydrations.get(key), 2, "exactly one successor");
      assert.equal(world.writers.peak, 1, "never two writers at once");
      assert.equal((yield* holderOf(key))?.epoch, c.mailroom.epoch);
      yield* a.close;
      yield* b.close;
      yield* c.close;
    })
  ));

test("a handover asked while the holder is still hydrating waits for it: one live actor, and the holder's own command is answered or fails cleanly", () =>
  scenario((world) =>
    Effect.gen(function* hydratingHandover() {
      const a = yield* activate(world);
      const b = yield* activate(world);
      const key = freshSeal();

      const hydration = yield* world.holdHydration;
      const first = yield* Effect.forkChild(Effect.result(a.add(key, 1)));
      yield* hydration.entered;

      const second = yield* Effect.forkChild(b.add(key, 10));
      yield* flush;

      assert.equal(
        (yield* holderOf(key))?.epoch,
        a.mailroom.epoch,
        "A keeps the key while it hydrates: B's handover waits, so one writer lives"
      );
      assert.equal(world.hydrations.get(key), 1, "B waits for A's hydration");

      yield* hydration.release;

      const answered = yield* Fiber.join(first);
      const total = yield* Fiber.join(second);

      assert.equal(world.writers.peak, 1, "never two writers at once");
      assert.equal(
        world.actors.filter((actor) => actor.getSnapshot().status === "active")
          .length,
        1
      );

      if (Result.isSuccess(answered)) {
        assert.equal(answered.success, 1);
        assert.equal(total, 11, "B read what A committed");
      } else {
        assert.equal(total, 10, "A committed nothing");
      }

      assert.equal(world.disk.get(key), total);
      yield* a.close;
      yield* b.close;
    })
  ));

test("a hydration whose claim another holder took meanwhile registers no actor: its command fails cleanly, and the key stays with that holder", () =>
  scenario((world) =>
    Effect.gen(function* claimTaken() {
      const a = yield* activate(world);
      const key = freshSeal();
      const services = yield* Effect.context<never>();

      const hydration = yield* world.holdHydration;
      const asked = yield* Effect.forkChild(Effect.result(a.add(key, 1)));
      yield* hydration.entered;

      // Under the held hydration, the claim changes hands in the process-wide table without asking A to step down, as a
      // module copy sharing the table could: A's token is dropped, and a foreign holder claims the key.
      const token = (yield* holderOf(key))?.holder ?? "";

      yield* useProcessClaims((claims) =>
        claims
          .release(reviewClaim(key), token)
          .pipe(
            Effect.andThen(
              claims.claim(
                reviewClaim(key),
                "foreign#2",
                ActivationIdSchema.make("epoch-foreign"),
                () => Effect.runPromiseWith(services)(Effect.void)
              )
            )
          )
      ).pipe(Effect.provide(writerCapabilities));

      yield* hydration.release;

      const answered = yield* Fiber.join(asked);
      yield* flush;

      assert.ok(Result.isFailure(answered), "the hydration's command fails");
      assert.equal(answered.failure._tag, "ClaimContested");
      assert.equal(world.writers.live, 0, "the hydrated actor never went live");
      assert.ok(Option.isNone(yield* a.office.actor(key)));
      assert.equal((yield* holderOf(key))?.holder, "foreign#2");

      yield* useProcessClaims((claims) =>
        claims.release(reviewClaim(key), "foreign#2")
      ).pipe(Effect.provide(writerCapabilities));
      yield* a.close;
    })
  ));

test("past the close's 30-second cap the closer returns, but the old writer keeps its claim until its commit lands; the next activation becomes the writer right after", () => {
  expectWarnings(/closing the mailroom took longer than 30 seconds/u);

  return scenario((world) =>
    Effect.gen(function* overCap() {
      const a = yield* activate(world);
      const b = yield* activate(world);
      const key = freshSeal();
      yield* a.add(key, 1);

      let afterDrain = false;

      yield* Scope.addFinalizer(
        a.mailroom.afterDrain,
        Effect.sync(() => {
          afterDrain = true;
        })
      );

      const gate = yield* world.hold;
      const inFlight = yield* Effect.forkChild(a.add(key, 7));
      yield* gate.entered;

      const closing = yield* Effect.forkChild(a.close);
      yield* flush;
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(closing);

      assert.equal(
        (yield* holderOf(key))?.epoch,
        a.mailroom.epoch,
        "the old writer keeps its claim past the cap"
      );
      assert.equal(afterDrain, false, "and what outlives it is still held");

      const asked = yield* Effect.forkChild(b.add(key, 100));
      yield* flush;

      assert.equal(world.hydrations.get(key), 1, "no second writer");
      assert.equal((yield* holderOf(key))?.epoch, a.mailroom.epoch);

      yield* gate.release;

      assert.equal(yield* Fiber.join(inFlight), 8);
      assert.equal(yield* Fiber.join(asked), 108, "B read what A committed");
      assert.equal(world.writers.peak, 1, "never two writers at once");
      yield* flush;
      assert.equal(afterDrain, true, "closed once the old writer stopped");
      yield* b.close;
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("two capped handover waits leave custody with the writer still committing", () =>
  scenario((world) =>
    Effect.gen(function* handoverDeadline() {
      const a = yield* activate(world);
      const b = yield* activate(world);
      const key = freshSeal();
      const gate = yield* world.hold;
      const committing = yield* Effect.forkChild(a.add(key, 1));
      yield* gate.entered;
      const incumbent = yield* holderOf(key);
      assert.ok(incumbent);

      const waiting = yield* b
        .add(key, 100)
        .pipe(Effect.result, Effect.forkChild);

      yield* flush;
      yield* TestClock.adjust(30_000);
      const first = [waiting.pollUnsafe(), yield* holderOf(key)];
      yield* TestClock.adjust(29_999);
      const before = waiting.pollUnsafe();
      yield* TestClock.adjust(1);
      yield* flush;
      const atCap = waiting.pollUnsafe();
      const owner = yield* holderOf(key);
      const hydrated = world.hydrations.get(key);
      const persisted = world.disk.get(key);

      yield* gate.release;
      const saved = yield* Fiber.join(committing);
      const next = yield* b.add(key, 10);
      yield* a.close;
      yield* b.close;

      assert.deepEqual(
        first,
        [undefined, incumbent],
        "the first wait did not release custody"
      );
      assert.equal(
        before,
        undefined,
        "the contender is waiting just before the second cap"
      );
      assert.deepEqual(
        atCap,
        Exit.succeed(
          Result.fail(
            new ClaimContested({
              holder: incumbent.holder,
              key: reviewClaim(key),
            })
          )
        ),
        "two 30-second joins exhaust handover before the command deadline"
      );
      assert.deepEqual(
        owner,
        incumbent,
        "the contender cannot confiscate the writer's claim"
      );
      assert.equal(hydrated, 1, "no successor hydrated before release");
      assert.equal(
        persisted,
        undefined,
        "the incumbent still has a held commit"
      );
      assert.equal(saved, 1);
      assert.equal(
        next,
        11,
        "a later command reads the incumbent's completed commit"
      );
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("closing while a key hydrates waits for the hydration, which registers no actor and gives its claim back", () =>
  scenario((world) =>
    Effect.gen(function* closeMidHydration() {
      const a = yield* activate(world);
      const key = freshSeal();

      const hydration = yield* world.holdHydration;
      const asked = yield* Effect.forkChild(a.add(key, 1).pipe(Effect.flip));
      yield* hydration.entered;

      const closing = yield* Effect.forkChild(a.close);
      yield* flush;

      assert.equal(
        (yield* holderOf(key))?.epoch,
        a.mailroom.epoch,
        "the hydration still holds the claim"
      );

      yield* hydration.release;

      const refused = yield* Fiber.join(asked);

      assert.equal(refused._tag, "MailroomClosed");
      yield* Fiber.join(closing);
      assert.equal(yield* holderOf(key), undefined, "the claim went back");
      assert.equal(world.writers.live, 0, "and its actor stopped");
    })
  ));

test("standing down while a key hydrates waits for the hydration, which registers no actor and gives its claim back", () =>
  scenario((world) =>
    Effect.gen(function* suspendMidHydration() {
      const a = yield* activate(world);
      const key = freshSeal();

      const hydration = yield* world.holdHydration;
      const asked = yield* Effect.forkChild(a.add(key, 1).pipe(Effect.flip));
      yield* hydration.entered;

      const standingDown = yield* Effect.forkChild(a.mailroom.suspend);
      yield* flush;
      yield* hydration.release;

      const refused = yield* Fiber.join(asked);

      assert.equal(refused._tag, "MailroomClosed");
      yield* Fiber.join(standingDown);
      assert.equal(yield* holderOf(key), undefined, "the claim went back");
      assert.equal(world.writers.live, 0, "and its actor stopped");
      assert.ok(Option.isNone(yield* a.office.peekWith(key, () => true)));

      // Leased again, it serves the key.
      yield* a.mailroom.resume;
      assert.equal(yield* a.add(key, 2), 2);
      yield* a.close;
    })
  ));

test("an ask cancels at its channel deadline without stopping the admitted commit", () =>
  scenario((world) =>
    Effect.gen(function* timedOut() {
      const a = yield* activate(world, "1 second");
      const key = freshSeal();
      const gate = yield* world.hold;

      const asked = yield* a.add(key, 1).pipe(Effect.result, Effect.forkChild);
      yield* gate.entered;
      const [writer] = world.actors;
      assert.ok(writer);
      const { accepted } = writer.getSnapshot().context;
      yield* TestClock.adjust(999);
      const beforeDeadline = asked.pollUnsafe();
      yield* TestClock.adjust(1);
      yield* flush;
      const atDeadline = asked.pollUnsafe();
      const { cancelled } = writer.getSnapshot().context;
      const persisted = world.disk.get(key);

      yield* gate.release;
      const total = yield* a.add(key, 0);
      yield* a.close;

      assert.equal(beforeDeadline, undefined, "the caller does not fail early");
      assert.deepEqual(
        atDeadline,
        Exit.succeed(
          Result.fail(
            new AskTimedOut({ key: reviewClaim(key), requestId: accepted })
          )
        ),
        "the caller failed for exactly the admitted request at its deadline"
      );
      assert.deepEqual(
        cancelled,
        [accepted],
        "the writer heard cooperative cancellation"
      );
      assert.equal(persisted, undefined, "the timed-out write is still held");
      assert.equal(total, 1, "the next command reads the completed commit");
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("an answered command whose actor stays busy after it returns to its caller at its deadline, not after the actor is idle", () =>
  scenario((world) =>
    Effect.gen(function* lingering() {
      const a = yield* activate(world, "1 second");
      const key = freshSeal();
      const linger = yield* world.holdLinger;
      const asked = yield* Effect.forkChild(a.add(key, 1));

      // The command answered; its actor is still busy with what it set going after the answer.
      yield* linger.entered;
      yield* flush;
      assert.equal(
        asked.pollUnsafe(),
        undefined,
        "the caller waits, within its deadline"
      );
      yield* TestClock.adjust("1 second");
      yield* flush;

      const early = asked.pollUnsafe();

      assert.ok(
        early !== undefined,
        "the caller has its answer at its deadline"
      );
      assert.deepEqual(early, Exit.succeed(1));

      yield* linger.release;
      yield* a.close;
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("a timed-out command's message says it may still complete, and how its caller finds out", () => {
  const requestId = RequestIdSchema.make("r");

  for (const [key, how] of [
    ["review:directorate-x", /directorate_wait/u],
    ["ship:ses_x", /\/directorate-ship status/u],
    ["binding:ses_x", /directorate_wait before starting another/u],
  ] as const) {
    const { message } = new AskTimedOut({ key, requestId });

    assert.match(message, /may still complete/u);
    assert.match(message, how);
    assert.doesNotMatch(message, /was cancelled/u);
  }
});

test("closing an activation, or standing it down, tells each actor it is being stopped, and it finishes what it queued first", () =>
  scenario((world) =>
    Effect.gen(function* flushed() {
      const a = yield* activate(world);
      const closed = freshSeal();
      const stoodDown = freshSeal();

      yield* a.add(stoodDown, 1);
      yield* a.mailroom.suspend;
      assert.deepEqual(world.flushed, [stoodDown], "standing down");

      yield* a.mailroom.resume;
      yield* a.add(closed, 1);
      yield* a.close;
      assert.deepEqual(world.flushed, [stoodDown, closed], "closing");
    })
  ));

test("an actor told it is being stopped gets FLUSH_DEADLINE (10 seconds) to finish what it queued: one still flushing is stopped at 10 seconds, not before; one that finishes sooner is stopped at once", () =>
  scenario((world) =>
    Effect.gen(function* grace() {
      const a = yield* activate(world);
      const b = yield* activate(world);
      const slow = freshSeal();
      const quick = freshSeal();

      // The slow toy never finishes flushing: the grace is all it gets.
      yield* a.add(slow, 1);
      const never = yield* world.holdFlush;
      yield* Effect.addFinalizer(() => never.release);

      const closing = yield* Effect.forkChild(a.close);
      yield* never.entered;
      yield* flush;
      yield* TestClock.adjust("9999 millis");
      yield* flush;
      assert.equal(
        world.writers.live,
        1,
        "an actor still flushing is not stopped before 10 seconds"
      );

      yield* TestClock.adjust("1 millis");
      yield* flush;
      assert.equal(
        world.writers.live,
        0,
        "an actor still flushing is stopped at 10 seconds, not at the close's 30-second cap"
      );
      assert.deepEqual(world.flushed, [], "it never finished flushing");
      yield* Fiber.join(closing);

      // The quick toy finishes flushing at 3 seconds: it is stopped then, with no more time passing.
      yield* b.add(quick, 1);
      const done = yield* world.holdFlush;
      yield* Effect.addFinalizer(() => done.release);

      const closingB = yield* Effect.forkChild(b.close);
      yield* done.entered;
      yield* TestClock.adjust("3 seconds");
      yield* done.release;
      yield* flush;
      assert.equal(
        world.writers.live,
        0,
        "an actor that finished flushing is stopped at once"
      );
      assert.deepEqual(world.flushed, [quick], "after it finished flushing");
      yield* Fiber.join(closingB);
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("a foreign holder survives exactly three claim attempts, or an immediate close or last cancellation", () =>
  scenario((world) =>
    Effect.gen(function* foreignClaim() {
      const claims = yield* WriterClaims;

      for (const ending of ["exhausted", "close", "cancel"]) {
        const key = freshSeal();
        const claim = reviewClaim(key);
        const epoch = ActivationIdSchema.make("epoch-foreign");
        const token = "foreign#1";
        const native = yield* processClaims;
        yield* Effect.acquireRelease(
          native.claim(
            claim,
            token,
            epoch,
            () => Promise.withResolvers<undefined>().promise
          ),
          () => native.release(claim, token)
        );

        const holder = yield* claims.holderOf(claim);
        assert.equal(holder?.epoch, epoch);
        assert.equal(holder?.holder, token);

        let attempts = 0;
        let waits = 0;

        const observed = Layer.succeed(WriterClaims, {
          ...claims,
          claim: (...input) =>
            Effect.sync(() => {
              attempts += 1;
            }).pipe(Effect.andThen(claims.claim(...input))),
          requestHandover: (target) =>
            Effect.sync(() => {
              waits += 1;
            }).pipe(Effect.andThen(claims.requestHandover(target))),
        });

        const a = yield* activate(
          world,
          undefined,
          Layer.merge(writerCapabilities, observed)
        );

        const ask = yield* Effect.forkChild(a.add(key, 1));
        yield* flush;
        assert.deepEqual([attempts, waits], [1, 1]);

        if (ending === "exhausted") {
          for (const expected of [1, 2]) {
            yield* TestClock.adjust(29_999);
            yield* flush;
            assert.deepEqual(
              [attempts, waits],
              [expected, expected],
              "handover still waiting before its cap"
            );
            assert.equal(ask.pollUnsafe(), undefined);
            yield* TestClock.adjust(1);
            yield* flush;
          }

          assert.deepEqual(
            [attempts, waits],
            [3, 2],
            "third held claim exhausts retries"
          );
          const failure = yield* Effect.flip(Fiber.join(ask));
          assert.ok(failure instanceof ClaimContested);
          assert.equal(failure.holder, token);
          assert.equal(failure.key, claim);
        } else if (ending === "close") {
          const close = yield* Effect.forkChild(a.close);
          yield* flush;
          assert.notEqual(
            close.pollUnsafe(),
            undefined,
            "close does not wait for the foreign handover"
          );
          yield* Fiber.join(close);
          assert.deepEqual([attempts, waits], [1, 1]);
        } else {
          const another = yield* Effect.forkChild(a.add(key, 2));
          yield* flush;
          const probe = inspection().settled.get(a.mailroom.epoch);
          assert.ok(probe);
          yield* Fiber.interrupt(ask);
          yield* flush;
          assert.equal(probe(), false, "one caller is still waiting");
          assert.equal(another.pollUnsafe(), undefined);
          yield* Fiber.interrupt(another);
          yield* flush;
          assert.equal(
            probe(),
            true,
            "last cancellation stops the claiming Pump"
          );
          assert.deepEqual([attempts, waits], [1, 1]);
        }

        assert.deepEqual(yield* claims.holderOf(claim), holder);
        assert.equal(
          world.hydrations.get(key),
          undefined,
          "no writer hydrated under a foreign claim"
        );
        yield* a.close;
      }
    }).pipe(Effect.provide([TestClock.layer(), writerCapabilities]))
  ));

test("a tell or an observe for a key a holder never hands over gives up within a tool's deadline", () =>
  scenario((world) =>
    Effect.gen(function* foreign() {
      const a = yield* activate(world);
      const key = freshSeal();
      const services = yield* Effect.context<never>();

      yield* useProcessClaims((claims) =>
        claims.claim(
          reviewClaim(key),
          "foreign#1",
          ActivationIdSchema.make("epoch-foreign"),
          () => Effect.runPromiseWith(services)(Effect.never)
        )
      ).pipe(Effect.provide(writerCapabilities));

      const told = yield* Effect.forkChild(
        Effect.flip(a.office.tell(key, { type: "PAUSE" }))
      );

      const observed = yield* Effect.forkChild(
        Effect.flip(Stream.runDrain(a.office.observe(key)))
      );

      for (let step = 0; step < 4; step += 1) {
        yield* flush;
        yield* TestClock.adjust("30 seconds");
      }

      for (const failure of [
        yield* Fiber.join(told),
        yield* Fiber.join(observed),
      ]) {
        assert.ok(
          Predicate.isTagged(failure, "ClaimContested") ||
            Predicate.isTagged(failure, "AskTimedOut"),
          String(failure)
        );
      }

      assert.equal(world.hydrations.get(key), undefined, "no second writer");
      yield* useProcessClaims((claims) =>
        claims.release(reviewClaim(key), "foreign#1")
      ).pipe(Effect.provide(writerCapabilities));
      yield* a.close;
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("direct reaches the served actor at once, past the job in flight, and never hydrates, claims, or queues; after a handover the old activation reaches no one", () =>
  scenario((world) =>
    Effect.gen(function* direct() {
      const a = yield* activate(world);
      const b = yield* activate(world);
      const key = freshSeal();
      const told = RequestIdSchema.make("direct-told");

      // Nothing runs the key: nothing is hydrated or claimed for it.
      assert.equal(
        yield* a.office.direct(key, { requestId: told, type: "cancel" }),
        false,
        "direct reaches no one when nothing runs the key"
      );
      assert.equal(
        world.hydrations.get(key),
        undefined,
        "direct never hydrates"
      );
      assert.equal(yield* holderOf(key), undefined);

      yield* a.add(key, 1);

      // A job holds the actor: the direct send does not wait behind it.
      const gate = yield* world.hold;
      const inFlight = yield* Effect.forkChild(a.add(key, 2));
      yield* gate.entered;

      assert.equal(
        yield* a.office.direct(key, { requestId: told, type: "cancel" }),
        true
      );

      const actor = yield* a.office.actor(key);

      assert.ok(
        Option.exists(actor, (running) =>
          running.getSnapshot().context.cancelled.includes(told)
        ),
        "taken while the job still holds the actor"
      );

      yield* gate.release;
      assert.equal(yield* Fiber.join(inFlight), 3);

      // B takes the key over; A's direct send then reaches no one, and brings nothing up.
      assert.equal(yield* b.add(key, 10), 13);
      assert.equal(
        yield* a.office.direct(key, { requestId: told, type: "cancel" }),
        false
      );
      assert.ok(Option.isNone(yield* a.office.actor(key)));
      assert.equal(world.hydrations.get(key), 2, "A hydrated nothing again");
      assert.equal((yield* holderOf(key))?.epoch, b.mailroom.epoch);

      yield* a.close;
      yield* b.close;
    })
  ));

test("a Pump announces its stop on the key's bulletin once the claim is released, for every family", () =>
  scenario((world) =>
    Effect.gen(function* announced() {
      const a = yield* activate(world);
      const key = freshSeal();
      yield* a.add(key, 1);

      const binding = yield* a.family
        .register({
          ...readersFor<typeof toy>(
            (snapshot) => snapshot.context.accepted,
            (snapshot) => snapshot.hasTag("busy")
          ),
          cancel: (requestId) => ({ requestId, type: "cancel" as const }),
          claim: (id: string) => claimKey("binding", id),
          hydrate: (id: string) =>
            createEffectActor(toy, { input: { key: id, total: 0 } }),
          yielding: () => ({ type: "YIELD" as const }),
        })
        .pipe(
          Effect.provideService(
            Desk,
            Desk.of({
              commit: () => Effect.void,
              flush: () => Effect.void,
              gate: Effect.void,
              reply: a.adds.reply,
            })
          )
        );

      const session = `ses_announce-${(unique += 1)}`;

      yield* binding.observe(session).pipe(Stream.take(1), Stream.runDrain);

      const claims = yield* processClaims.pipe(
        Effect.provide(writerCapabilities)
      );

      /** What an observer in another activation hears: whether the claim was free when it heard. */
      const listen = (claim: ClaimKey) =>
        Effect.gen(function* listening() {
          const heard = Array.of<boolean>();
          const runSync = Effect.runSyncWith(yield* Effect.context<never>());

          const unsubscribe = yield* claims.subscribe(claim, () => {
            heard.push(runSync(claims.holderOf(claim)) === undefined);
          });

          yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

          return heard;
        });

      const reviewHeard = yield* listen(reviewClaim(key));
      const bindingHeard = yield* listen(claimKey("binding", session));

      yield* a.office.evict(key);
      yield* binding.evict(session);

      assert.deepEqual(reviewHeard, [true], "the review's stop, claim free");
      assert.deepEqual(bindingHeard, [true], "the binding's stop, claim free");

      yield* a.close;
    })
  ));

test("closing waits for every posted command to be heard before the root goes: an owner still recording what a refused post carried finishes recording it", () =>
  runPromise(
    makeWorld.pipe(
      Effect.flatMap((world) =>
        Effect.gen(function* postedOnClose() {
          const claims = yield* processClaims;
          const a = yield* activate(world);
          const key = freshSeal();

          const recorded = yield* Ref.make(
            Array.of<Exit.Exit<unknown, unknown>>()
          );

          // Another holder keeps the key and never hands it over: the post waits until the close fences it.
          yield* claims.claim(
            reviewClaim(key),
            "elsewhere",
            ActivationIdSchema.make("elsewhere-epoch"),
            () => Promise.withResolvers<undefined>().promise
          );

          // Its owner records what it heard only after a step of its own, as an owner marking it owed may.
          yield* a.office.post(
            a.adds,
            key,
            (requestId) => ({ fail: false, n: 1, requestId, type: "ADD" }),
            (exit) =>
              Effect.sleep("1 second").pipe(
                Effect.andThen(Ref.update(recorded, (seen) => [...seen, exit]))
              )
          );

          const closing = yield* Effect.forkChild(a.close);

          yield* flush;
          yield* TestClock.adjust("1 second");
          yield* flush;
          yield* Fiber.join(closing);

          const heard = yield* Ref.get(recorded);

          assert.equal(
            heard.length,
            1,
            "the owner finished recording the post before the root closed"
          );
          assert.ok(
            heard.every(
              (exit) =>
                Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
            ),
            "it recorded that the post was refused"
          );
          yield* claims.release(reviewClaim(key), "elsewhere");

          const posted = yield* a.office.post(
            a.adds,
            key,
            (requestId) => ({ fail: false, n: 1, requestId, type: "ADD" }),
            (exit) => Ref.update(recorded, (seen) => [...seen, exit])
          );

          const [, inline] = yield* Ref.get(recorded);

          assert.ok(
            inline,
            "the refused post calls back before returning its receipt"
          );

          const refused = yield* Effect.flip(posted.afterHandled);

          assert.ok(Predicate.isTagged(refused, "MailroomClosed"));
          assert.equal(
            Option.getOrUndefined(Exit.findErrorOption(inline)),
            refused
          );
        }).pipe(Effect.provide(writerCapabilities))
      ),
      Effect.scoped,
      Effect.provide(TestClock.layer())
    )
  ));
