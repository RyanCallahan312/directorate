import { afterEach, test } from "bun:test";
// The Mailroom over a toy pumpable machine: typed answers on success and failure, a busy actor asked again, a stopped
// actor rehydrated once, cooperative cancel around an uninterruptible commit, FIFO per key, deadlines on the test clock,
// contested claims between two activations, close fencing and draining, and dead-letter telemetry.
import assert from "node:assert/strict";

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
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Queue,
  Ref,
  Result,
  Schema,
  Scope,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { TestClock } from "effect/testing";

import { ActivationIdSchema } from "../../src/platform/activation-id.ts";
import type { ActivationId } from "../../src/platform/activation-id.ts";
import {
  ChangeBulletin,
  ClaimKeySchema,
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
} from "../../src/platform/host/hook-deadline.ts";
import {
  AskTimedOut,
  ClaimContested,
  inspection,
  KeyedActorFamily,
  Mailroom,
  MailroomTelemetry,
} from "../../src/platform/mailroom.ts";
import { RequestIdSchema } from "../../src/platform/mailroom/reply-channel.ts";
import type { Channel } from "../../src/platform/mailroom/reply-channel.ts";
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
import { checkpoints, sleepWitness } from "../sync.ts";
import { wallSleep } from "../wall-sleep.ts";

afterEach(verifyLogs);

/** The toy's refusal: an ADD asked to fail. */
class Refused extends Data.TaggedError("Refused")<{ readonly n: number }> {}

/** What the toy's work reaches: its activation's reply channel, the test's gate, and the store it commits to. */
class Desk extends Context.Service<
  Desk,
  {
    readonly commit: (key: string, total: number) => Effect.Effect<void>;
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

const NONE = RequestIdSchema.make("none");

const toy = setupEffect({
  actors: { pause, work },
  schemas: {
    context: Schema.Struct({
      accepted: RequestIdSchema,
      cancelled: Schema.Array(RequestIdSchema),
      fail: Schema.Boolean,
      key: Schema.String,
      n: Schema.Finite,
      total: Schema.Finite,
    }),
    events: {
      ADD: Schema.Struct({
        fail: Schema.Boolean,
        n: Schema.Finite,
        requestId: RequestIdSchema,
      }),
      CRASH: Schema.Struct({}),
      PAUSE: Schema.Struct({}),
      STOP: Schema.Struct({}),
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
  const finalizing = yield* makeGate;

  const commitObservers = Array.of<(key: string, total: number) => void>();
  const hydrateObservers = Array.of<(key: string) => void>();

  return {
    actors: Array.of<EffectActor<typeof toy>>(),
    commitObservers,
    disk: new Map<string, number>(),
    /** The keys whose toy flushed before it stopped. */
    flushed: Array.of<string>(),
    /** Holds the next commit (or pause) at the gate: `entered` once it waits there, `release` lets it through. */
    hold: committing.hold,
    holdFinalizer: finalizing.hold,
    /** Holds the next hydration before it creates its actor. */
    holdHydration: hydrating.hold,
    /** Holds the next command after it answered, its actor still busy. */
    holdLinger: lingering.hold,
    hydrateObservers,
    hydrations: new Map<string, number>(),
    passFinalizer: finalizing.pass,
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
const activate = Effect.fnUntraced(function* activation(
  world: World,
  deadline?: Duration.Input,
  capabilities: typeof writerCapabilities = writerCapabilities
) {
  const scope = yield* Scope.make();

  const services = yield* Layer.buildWithScope(
    Mailroom.services.pipe(
      Layer.provide(capabilities),
      Layer.provide(SecureRandom.layerWebCrypto)
    ),
    scope
  );

  const mailroom = Context.get(services, Mailroom);
  const telemetry = Context.get(services, MailroomTelemetry);
  const adds = yield* mailroom.channel<number, Refused>(deadline);

  const desk = Desk.of({
    commit: (key, total) =>
      Effect.sync(() => {
        world.disk.set(key, total);

        for (const observe of world.commitObservers) {
          observe(key, total);
        }
      }),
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

            for (const observe of world.hydrateObservers) {
              observe(key);
            }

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
                    world.flushed.push(key);
                  })
                )
              )
            );

            return actor;
          }),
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

const scenario = async <A, E>(
  body: (world: World) => Effect.Effect<A, E, Scope.Scope>
) => await runPromise(makeWorld.pipe(Effect.flatMap(body), Effect.scoped));

/** Who holds `key`'s review claim now, if anyone. */
const holderOf = (key: SealId) =>
  useProcessClaims((claims) => claims.holderOf(reviewClaim(key))).pipe(
    Effect.provide(writerCapabilities)
  );

/** Lets the fibers the last step woke run as far as they can. */
const flush = Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));

test("reply channels isolate requests, preserve first exits, and forget only their own entry", async () => {
  await scenario((world) =>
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
  );
});

test("ask answers with the command's typed success or failure, after the actor admitted it", async () => {
  await scenario((world) =>
    Effect.gen(function* typed() {
      const a = yield* activate(world);
      const key = freshSeal();

      assert.equal(yield* a.add(key, 2), 2);
      assert.equal(yield* a.add(key, 3), 5);

      const refused = yield* a.add(key, 7, true).pipe(Effect.flip);

      assert.ok(Schema.is(Schema.instanceOf(Refused))(refused));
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
  );
});

test("a command that meets a busy actor waits for it and is offered again", async () => {
  await scenario((world) =>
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
  );
});

test("an actor that stopped before admitting a command is rehydrated once; one that stops after admitting it fails the ask", async () => {
  await scenario((world) =>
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
  );
});

test("interrupting the caller cancels its command cooperatively: the uninterruptible commit finishes before the next command", async () => {
  await scenario((world) =>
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
  );
});

test("commands on one key run one at a time, in the order they were asked", async () => {
  await scenario((world) =>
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
  );
});

test("a command not answered within its channel's deadline times out and is cancelled", async () => {
  await scenario((world) =>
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
  );
});

test("a competing activation receives ClaimContested while the incumbent commits, then may retry after release", async () => {
  await scenario((world) =>
    Effect.gen(function* contested() {
      const a = yield* activate(world);
      const b = yield* activate(world);
      const key = freshSeal();

      yield* a.add(key, 2);

      // A's command in flight finishes before it hands the key over.
      const gate = yield* world.hold;
      const inFlight = yield* Effect.forkChild(a.add(key, 3));
      yield* gate.entered;

      yield* Effect.gen(function* whileCommitting() {
        const refused = yield* b.add(key, 10).pipe(Effect.flip);
        assert.ok(Schema.is(ClaimContested)(refused));
        assert.equal(refused.holder, a.mailroom.epoch);
        assert.equal(world.hydrations.get(key), 1);
        assert.equal((yield* holderOf(key))?.epoch, a.mailroom.epoch);
      }).pipe(Effect.ensuring(gate.release));

      assert.equal(yield* Fiber.join(inFlight), 5);
      assert.equal(yield* a.add(key, 1), 6, "the incumbent still serves");
      yield* a.close;
      assert.equal(
        yield* b.add(key, 10),
        16,
        "the successor reads the committed state"
      );
      assert.equal(world.writers.peak, 1);
      yield* b.close;
    })
  );
});

test("an idle writer END releases custody without a subsequent command or close", async () => {
  await scenario((world) =>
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
  );
});

const bindingKey = (seal: SealId) => ClaimKeySchema.make(`binding:${seal}`);

test("closing an activation fences new commands and drains both families before releasing their claims", async () => {
  await scenario((world) =>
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
  );
});

test("an event no actor could take is counted and logged as a dead letter", async () => {
  expectWarnings(/dead letter TICK \(internalEvent\)/u);

  await scenario((world) =>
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

test("the nested hook wait shares the outer cutoff and only a typed cut warns and falls back", async () => {
  expectWarnings(
    /the second wait did not answer within the hook's 10s: proceed without it/u
  );

  await runPromise(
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

test("a configured hook command and a default command spend different budgets in the same FIFO", async () => {
  await scenario((world) =>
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
  );
});

test("an idle empty Pump is quiescent when the aggregate errors before claim release", async () => {
  await scenario((world) =>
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
      const run = Effect.runSyncWith(yield* Effect.context());

      const atError =
        yield* Deferred.make<
          readonly [boolean, Effect.Success<ReturnType<typeof holderOf>>]
        >();

      const subscription = writer.subscribe({
        error: () => {
          Deferred.doneUnsafe(
            atError,
            Exit.succeed([probe(), run(holderOf(key))])
          );
        },
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          subscription.unsubscribe();
        })
      );
      writer.send({ type: "CRASH" });
      const [quiet, stillHeld] = yield* Deferred.await(atError);
      assert.equal(quiet, true, "no live writer is quiet");
      assert.deepEqual(stillHeld, holder, "quiet is not claim release");
      yield* a.close;
    })
  );
});

test("ordinary asks on two keys spend their 120-second deadline in the queue", async () => {
  await scenario((world) =>
    Effect.gen(function* queueDeadline() {
      const a = yield* activate(world);

      const occupy = Effect.fnUntraced(function* occupyWriter(key: SealId) {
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
  );
});

test("activation quiescence does not join an entered post callback", async () => {
  await scenario((world) =>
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
  );
});

test("the latest stand-down intent wins without restarting the writer's drain", async () => {
  await scenario((world) =>
    Effect.gen(function* latestIntent() {
      const a = yield* Effect.acquireRelease(
        activate(world),
        (activation) => activation.close
      );

      const key = freshSeal();
      yield* a.add(key, 1);

      const gate = yield* world.holdFinalizer;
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
  );
});

test("a hydration whose claim another holder took meanwhile registers no actor: its command fails cleanly, and the key stays with that holder", async () => {
  await scenario((world) =>
    Effect.gen(function* claimTaken() {
      const a = yield* activate(world);
      const key = freshSeal();
      const hydration = yield* world.holdHydration;
      const asked = yield* Effect.forkChild(Effect.result(a.add(key, 1)));
      yield* hydration.entered;

      const foreign = ActivationIdSchema.make("epoch-foreign");
      yield* WriterClaims.use((claims) =>
        claims
          .release(reviewClaim(key), a.mailroom.epoch)
          .pipe(Effect.andThen(claims.claim(reviewClaim(key), foreign)))
      ).pipe(Effect.provide(writerCapabilities));

      yield* hydration.release;

      const answered = yield* Fiber.join(asked);
      yield* flush;

      assert.ok(Result.isFailure(answered), "the hydration's command fails");
      assert.equal(answered.failure._tag, "ClaimContested");
      assert.equal(world.writers.live, 0, "the hydrated actor never went live");
      assert.ok(Option.isNone(yield* a.office.actor(key)));
      assert.equal((yield* holderOf(key))?.holder, foreign);

      yield* useProcessClaims((claims) =>
        claims.release(reviewClaim(key), foreign)
      ).pipe(Effect.provide(writerCapabilities));
      yield* a.close;
    })
  );
});

test("past the close's 30-second cap the closer returns, but the old writer keeps its claim until its commit lands; the next activation becomes the writer right after", async () => {
  expectWarnings(/closing the mailroom took longer than 30 seconds/u);

  await scenario((world) =>
    Effect.gen(function* overCap() {
      const sync = yield* checkpoints;
      const witness = yield* sleepWitness(sync.diagnostics);
      const key = freshSeal();
      const keyClaim = reviewClaim(key);
      const order: string[] = [];
      const commitLanded = yield* sync.checkpoint("commit-landed");
      const claimReleased = yield* sync.checkpoint("claim-released");
      const afterDrainClosed = yield* sync.checkpoint("after-drain-closed");

      const observeBulletin = Effect.gen(function* observeRelease() {
        const real = yield* ChangeBulletin;
        const writers = yield* WriterClaims;

        return ChangeBulletin.of({
          ...real,
          announce: (claim) =>
            writers.holderOf(claim).pipe(
              Effect.tap((holder) =>
                Effect.sync(() => {
                  if (claim === keyClaim) {
                    assert.equal(
                      world.disk.get(key),
                      8,
                      "the commit lands before the claim is released"
                    );
                    assert.equal(
                      holder,
                      undefined,
                      "the claim is free before its release is announced"
                    );
                    order.push("claim-released");
                    claimReleased.reachUnsafe(true);
                  }
                })
              ),
              Effect.andThen(real.announce(claim))
            ),
        });
      });

      const observedCapabilities = Layer.effectContext(
        observeBulletin.pipe(
          Effect.map((bulletin) => Context.make(ChangeBulletin, bulletin))
        )
      ).pipe(Layer.provideMerge(writerCapabilities));

      const a = yield* witness.provide(
        activate(world, undefined, observedCapabilities)
      );

      const b = yield* activate(world);
      yield* a.add(key, 1);

      let afterDrain = false;
      let afterDrainDisk: number | undefined;
      let afterDrainHolder: ActivationId | undefined;

      yield* Scope.addFinalizer(
        a.mailroom.afterDrain,
        Effect.gen(function* afterDrainDone() {
          afterDrainDisk = world.disk.get(key);
          afterDrainHolder = (yield* holderOf(key))?.holder;
          afterDrain = true;
          order.push("afterDrain-closed");
          yield* afterDrainClosed.reach(true);
        })
      );

      world.commitObservers.push((committedKey, total) => {
        if (committedKey === key && total === 8) {
          assert.equal(
            afterDrain,
            false,
            "afterDrain is still held as the commit lands"
          );
          order.push(`commit:${total}`);
          commitLanded.reachUnsafe(true);
        }
      });

      world.hydrateObservers.push((hydratedKey) => {
        if (hydratedKey === key) {
          order.push("successor-hydrated");
        }
      });

      const gate = yield* world.hold;

      yield* Effect.gen(function* timedCloseSchedule() {
        const inFlight = yield* Effect.forkChild(a.add(key, 7));
        yield* sync.watchdog("commit-gate-entered", gate.entered);

        yield* witness.clear;
        const closing = yield* Effect.forkChild(a.close);
        const cap = yield* witness.nextArmed();

        assert.ok(
          Duration.isPositive(cap.duration),
          "the close cap timer is armed"
        );

        yield* TestClock.adjust("29999 millis");
        assert.equal(
          closing.pollUnsafe(),
          undefined,
          "close stays pending until the 30-second cap"
        );
        assert.equal(
          Duration.toMillis(cap.duration),
          30_000,
          "the close's 30-second cap is armed"
        );

        yield* TestClock.adjust("1 millis");
        yield* sync.watchdog("close-return", Fiber.join(closing));

        assert.equal(
          (yield* holderOf(key))?.epoch,
          a.mailroom.epoch,
          "the old writer keeps its claim past the cap"
        );
        assert.equal(afterDrain, false, "and what outlives it is still held");
        assert.equal(
          world.disk.get(key),
          1,
          "the held commit has not landed yet"
        );

        const refused = yield* b.add(key, 100).pipe(Effect.flip);
        assert.ok(Schema.is(ClaimContested)(refused));
        assert.equal(refused.holder, a.mailroom.epoch);

        assert.equal(world.hydrations.get(key), 1, "no second writer");
        assert.equal((yield* holderOf(key))?.epoch, a.mailroom.epoch);

        yield* gate.release;

        assert.equal(
          yield* sync.watchdog("in-flight-commit", Fiber.join(inFlight)),
          8
        );
        yield* sync.watchdog("commit-landed", commitLanded.await);
        yield* sync.watchdog("claim-released", claimReleased.await);
        yield* sync.watchdog("after-drain-closed", afterDrainClosed.await);

        assert.equal(afterDrain, true, "closed once the old writer stopped");
        assert.equal(
          afterDrainDisk,
          8,
          "the commit lands before afterDrain closes"
        );
        assert.equal(
          afterDrainHolder,
          undefined,
          "the claim is released before afterDrain closes"
        );
        assert.equal(
          yield* holderOf(key),
          undefined,
          "the old writer released its claim after its commit landed"
        );
        assert.equal(
          world.hydrations.get(key),
          1,
          "successor has not hydrated until asked after release"
        );
        assert.equal(yield* b.add(key, 100), 108, "B read what A committed");
        assert.equal(
          world.hydrations.get(key),
          2,
          "successor hydrated once after release"
        );
        assert.deepEqual(
          order,
          [
            "commit:8",
            "claim-released",
            "afterDrain-closed",
            "successor-hydrated",
          ],
          "commit lands before claim release, afterDrain close, and successor hydration"
        );
        assert.equal(world.writers.peak, 1, "never two writers at once");
      }).pipe(Effect.ensuring(gate.release.pipe(Effect.andThen(b.close))));
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("closing while a key hydrates waits for the hydration, which registers no actor and gives its claim back", async () => {
  await scenario((world) =>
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
  );
});

test("standing down while a key hydrates waits for the hydration, which registers no actor and gives its claim back", async () => {
  await scenario((world) =>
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
  );
});

test("an ask cancels at its channel deadline without stopping the admitted commit", async () => {
  await scenario((world) =>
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
  );
});

test("an answered command whose actor stays busy after it returns to its caller at its deadline, not after the actor is idle", async () => {
  await scenario((world) =>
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
  );
});

test("a timed-out command's message says it may still complete, and how its caller finds out", () => {
  const requestId = RequestIdSchema.make("r");

  for (const [key, how] of [
    ["review:directorate-x", /directorate_wait/u],
    ["binding:ses_x", /directorate_wait before starting another/u],
  ] as const) {
    const { message } = new AskTimedOut({
      key: ClaimKeySchema.make(key),
      requestId,
    });

    assert.match(message, /may still complete/u);
    assert.match(message, how);
    assert.doesNotMatch(message, /was cancelled/u);
  }
});

test("tell and observe refuse a key held by another activation", async () => {
  await scenario((world) =>
    Effect.gen(function* contestedDelivery() {
      const a = yield* activate(world);
      const key = freshSeal();
      const foreign = ActivationIdSchema.make("foreign-tell-observe");
      yield* WriterClaims.use((claims) =>
        claims.claim(reviewClaim(key), foreign)
      ).pipe(Effect.provide(writerCapabilities));

      const told = yield* a.office
        .tell(key, { type: "PAUSE" })
        .pipe(Effect.flip);

      const observed = yield* Stream.runDrain(a.office.observe(key)).pipe(
        Effect.flip
      );

      assert.ok(Schema.is(ClaimContested)(told));
      assert.ok(Schema.is(ClaimContested)(observed));
      assert.equal(world.hydrations.get(key), undefined, "no second writer");
      yield* useProcessClaims((claims) =>
        claims.release(reviewClaim(key), foreign)
      ).pipe(Effect.provide(writerCapabilities));
      yield* a.close;
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("direct reaches the served actor at once, past the job in flight, and never hydrates, claims, or queues; after release the old activation reaches no one", async () => {
  await scenario((world) =>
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

      // B takes the key after A evicts its writer.
      yield* a.office.evict(key);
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
  );
});

test("a Pump announces its stop on the key's bulletin once the claim is released, for every family", async () => {
  await scenario((world) =>
    Effect.gen(function* announced() {
      const published = new Map<ClaimKey, (ActivationId | undefined)[]>();

      const observeBulletin = Effect.gen(function* observedBulletin() {
        const real = yield* ChangeBulletin;
        const writers = yield* WriterClaims;

        return ChangeBulletin.of({
          ...real,
          announce: (claim) =>
            writers.holderOf(claim).pipe(
              Effect.tap((holder) =>
                Effect.sync(() => {
                  const seen = published.get(claim) ?? [];
                  seen.push(holder?.holder);
                  published.set(claim, seen);
                })
              ),
              Effect.andThen(real.announce(claim))
            ),
        });
      });

      const observedCapabilities = Layer.effectContext(
        observeBulletin.pipe(
          Effect.map((bulletin) => Context.make(ChangeBulletin, bulletin))
        )
      ).pipe(Layer.provideMerge(writerCapabilities));

      const a = yield* activate(world, undefined, observedCapabilities);
      const key = freshSeal();
      yield* a.add(key, 1);

      const binding = yield* a.family
        .register({
          ...readersFor<typeof toy>(
            (snapshot) => snapshot.context.accepted,
            (snapshot) => snapshot.hasTag("busy")
          ),
          cancel: (requestId) => ({ requestId, type: "cancel" as const }),
          claim: (id: string) => ClaimKeySchema.make(`binding:${id}`),
          hydrate: (id: string) =>
            createEffectActor(toy, { input: { key: id, total: 0 } }),
        })
        .pipe(
          Effect.provideService(
            Desk,
            Desk.of({
              commit: () => Effect.void,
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

      const reviewKey = reviewClaim(key);
      const sessionKey = ClaimKeySchema.make(`binding:${session}`);
      const reviewHeard = yield* claims.subscribe(reviewKey);
      const bindingHeard = yield* claims.subscribe(sessionKey);

      yield* a.office.evict(key);
      assert.equal(
        yield* Queue.size(reviewHeard),
        1,
        "the review's stop, claim free"
      );
      assert.deepEqual(
        published.get(reviewKey),
        [undefined],
        "the review claim was already free when its stop was announced"
      );
      assert.equal(
        yield* claims.holderOf(reviewKey),
        undefined,
        "the review's claim is free"
      );

      yield* binding.evict(session);
      assert.equal(
        yield* Queue.size(bindingHeard),
        1,
        "the binding's stop, claim free"
      );
      assert.deepEqual(
        published.get(sessionKey),
        [undefined],
        "the binding claim was already free when its stop was announced"
      );
      assert.equal(
        yield* claims.holderOf(sessionKey),
        undefined,
        "the binding's claim is free"
      );

      yield* a.close;
    })
  );
});

test("closing waits for every posted command to be heard before the root goes: an owner still recording what a refused post carried finishes recording it", async () => {
  await runPromise(
    makeWorld.pipe(
      Effect.flatMap((world) =>
        Effect.gen(function* postedOnClose() {
          const claims = yield* processClaims;
          const a = yield* activate(world);
          const key = freshSeal();

          const recorded = yield* Ref.make(
            Array.of<Exit.Exit<unknown, unknown>>()
          );

          const foreign = ActivationIdSchema.make("elsewhere-epoch");
          yield* WriterClaims.use((writers) =>
            writers.claim(reviewClaim(key), foreign)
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
          yield* claims.release(reviewClaim(key), foreign);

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
  );
});
