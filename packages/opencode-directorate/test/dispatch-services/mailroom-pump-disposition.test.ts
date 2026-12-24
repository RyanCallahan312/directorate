import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  createEffectActor,
  createEffectLogic,
  setupEffect,
  waitFor,
} from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import {
  Context,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Latch,
  Layer,
  Path,
  Queue,
  Result,
  Schema,
  Scope,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { TestClock } from "effect/testing";
import type { EventRejection } from "xstate";

import {
  ClaimKeySchema,
  writerCapabilities,
  WriterClaims,
} from "../../src/platform/claims.ts";
import {
  KeyedActorFamily,
  Mailroom,
  NotAdmitted,
  WriterStopped,
} from "../../src/platform/mailroom.ts";
import { RequestIdSchema } from "../../src/platform/mailroom/reply-channel.ts";
import type { RequestId } from "../../src/platform/mailroom/reply-channel.ts";
import { actorSystemOf } from "../actor-system.ts";
import { drained } from "../actors.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { readersFor } from "../machine-protocol/family-readers.ts";
import { makeScratchDir } from "../scratch.ts";

afterEach(verifyLogs);

const Write = Schema.Struct({ amount: Schema.Finite, id: RequestIdSchema });

class Desk extends Context.Service<
  Desk,
  (write: typeof Write.Type) => Effect.Effect<void>
>()("test/PumpDispositionDesk") {}

const work = createEffectLogic({
  effect: ({ input }) =>
    Desk.use((run) => run(input)).pipe(Effect.uninterruptible),
  schemas: { input: Write },
});

const writer = setupEffect({
  actors: { work },
  schemas: {
    context: Schema.Struct({
      cancelled: Schema.optionalKey(RequestIdSchema),
      ignored: Schema.Int,
      write: Write,
    }),
    events: {
      CANCEL: Schema.Struct({ id: RequestIdSchema }),
      PAUSE: Schema.Struct({}),
      RESUME: Schema.Struct({}),
      WRITE: Write,
    },
  },
}).createMachine({
  context: {
    ignored: 0,
    write: { amount: 0, id: RequestIdSchema.make("none") },
  },
  initial: "idle",
  states: {
    idle: {
      on: {
        PAUSE: { target: "paused" },
        WRITE: ({ context, event }) => ({
          context: {
            ...context,
            write: { amount: event.amount, id: event.id },
          },
          target: "working",
        }),
      },
    },
    paused: {
      on: {
        RESUME: { target: "idle" },
        WRITE: ({ context }) => ({
          context: { ...context, ignored: context.ignored + 1 },
        }),
      },
      tags: ["busy"],
    },
    working: {
      invoke: {
        input: ({ context }) => context.write,
        onDone: { target: "idle" },
        src: "work",
      },
      on: {
        CANCEL: ({ context, event }) => ({
          context: { ...context, cancelled: event.id },
        }),
      },
      tags: ["busy"],
    },
  },
});

let nextScenario = 0;

const scenario = Effect.gen(function* scenario() {
  const scope = yield* Scope.Scope;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  nextScenario += 1;
  const key = `disposition-${nextScenario}`;

  const dir = yield* makeScratchDir("directorate-disposition-");
  const file = paths.join(dir, "total");
  yield* fs.writeFileString(file, "0");

  const read = fs.readFileString(file).pipe(Effect.map(Number), Effect.orDie);
  const actors = Array.of<EffectActor<typeof writer>>();
  const offers = Array.of<{ id: RequestId; writer: number }>();
  const late = Array.of<boolean>();
  const entered = yield* Latch.make();
  const release = yield* Latch.make();
  const answered = yield* Latch.make();
  const linger = yield* Latch.make();
  const claiming = yield* Queue.make<number>();
  let claimsStarted = 0;

  const controls = {
    beforeOffer: (_actor: EffectActor<typeof writer>): void => undefined,
    commit: true,
    hold: false,
    holdAfterReply: false,
    holdClaim: (_ordinal: number): boolean => false,
  };

  const capabilities = yield* Layer.buildWithScope(writerCapabilities, scope);
  const claims = Context.get(capabilities, WriterClaims);

  const services = yield* Layer.buildWithScope(
    Mailroom.services.pipe(
      Layer.provide(
        Layer.succeed(WriterClaims, {
          ...claims,
          claim: (...args) =>
            Effect.suspend(() => {
              claimsStarted += 1;

              return controls.holdClaim(claimsStarted)
                ? Queue.offer(claiming, claimsStarted).pipe(
                    Effect.andThen(Effect.interruptible(Effect.never))
                  )
                : claims.claim(...args);
            }),
        })
      ),
      Layer.provide(SecureRandom.layerWebCrypto)
    ),
    scope
  ).pipe(Effect.provideContext(capabilities));

  const channel = yield* Context.get(services, Mailroom).channel<
    number,
    never
  >();

  const office = yield* Context.get(services, KeyedActorFamily)
    .register({
      ...readersFor<typeof writer>(
        (snapshot) => snapshot.context.write.id,
        (snapshot) => snapshot.hasTag("busy")
      ),
      cancel: (id) => ({ id, type: "CANCEL" as const }),
      claim: (id: string) => ClaimKeySchema.make(`review:${id}`),
      hydrate: () =>
        createEffectActor(writer).pipe(
          Effect.tap((actor) => Effect.sync(() => actors.push(actor)))
        ),
    })
    .pipe(
      Effect.provideService(Desk, ({ id, amount }) =>
        Effect.gen(function* commit() {
          if (amount === 1) {
            yield* entered.open;

            if (controls.hold) {
              yield* release.await;
            }

            if (!controls.commit) {
              return;
            }
          }

          const total = (yield* read) + amount;

          if (amount !== 0) {
            yield* fs.writeFileString(file, String(total)).pipe(Effect.orDie);
          }

          const heard = yield* channel.reply(id, Exit.succeed(total));

          if (amount === 1) {
            late.push(heard);
            yield* answered.open;

            if (controls.holdAfterReply) {
              yield* linger.await;
            }
          }
        })
      )
    );

  yield* Effect.addFinalizer(() =>
    release.open.pipe(Effect.andThen(linger.open))
  );

  const ask = (amount: number) =>
    office.ask(channel, key, (id) => {
      const actor = actors.at(-1);
      assert.ok(actor);
      controls.beforeOffer(actor);
      offers.push({ id, writer: actors.length });

      return { amount, id, type: "WRITE" };
    });

  return {
    actors,
    answered,
    ask,
    claiming,
    claimsStarted: () => claimsStarted,
    controls,
    entered,
    evict: office.evict(key),
    late,
    linger,
    offers,
    read,
    release,
  };
});

const run = async <E>(
  body: (rig: Effect.Success<typeof scenario>) => Effect.Effect<void, E>
) => {
  await runPromise(
    scenario.pipe(
      Effect.flatMap(body),
      Effect.scoped,
      Effect.provide([TestClock.layer(), NodeFileSystem.layer, NodePath.layer])
    )
  );
};

test("a replied ask waits on its busy writer but need not wait for idle after stop", async () => {
  await run((rig) =>
    Effect.gen(function* busyStop() {
      rig.controls.holdAfterReply = true;
      const asked = yield* Effect.forkChild(rig.ask(1));
      yield* rig.answered.await;
      yield* drained;
      assert.equal(
        asked.pollUnsafe(),
        undefined,
        "reply alone did not finish a busy ask"
      );
      const actor = rig.actors.at(-1);
      assert.ok(actor);
      assert.ok(actor.getSnapshot().hasTag("busy"));
      actor.stop();
      yield* drained;
      assert.deepEqual(
        asked.pollUnsafe(),
        Exit.succeed(1),
        "stop released the waiter at the same clock time"
      );
    })
  );
});

test("a writer stopped by the ask event factory is replaced without sending it a dead letter", async () => {
  await run((rig) =>
    Effect.gen(function* stoppedBeforeOffer() {
      assert.equal(yield* rig.ask(4), 4);
      const [incumbent] = rig.actors;
      assert.ok(incumbent);

      const rejected: string[] = [];

      const system = actorSystemOf(incumbent);

      const subscription = system.onRejectedEvent(
        ({ event }: EventRejection) => {
          rejected.push(event.type);
        }
      );

      rig.controls.beforeOffer = (actor) => {
        if (actor === incumbent) {
          actor.stop();
          assert.equal(actor.getSnapshot().status, "stopped");
        }
      };

      const answer = yield* rig.ask(1).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            subscription.unsubscribe();
          })
        )
      );

      assert.equal(answer, 5);
      assert.equal(yield* rig.read, 5);
      assert.equal(rig.actors.length, 2);

      const [, first] = rig.offers;
      assert.ok(first);
      assert.deepEqual(rig.offers.slice(1), [
        { id: first.id, writer: 1 },
        { id: first.id, writer: 2 },
      ]);
      assert.deepEqual(rejected, []);
    })
  );
});

test("stopping from the admission snapshot loses the receipt but does not replay the unanswered write", async () => {
  await run((rig) =>
    Effect.gen(function* lostReceipt() {
      for (const commit of [false, true]) {
        rig.controls.commit = commit;
        rig.controls.hold = true;
        yield* rig.release.close;
        yield* rig.entered.close;
        const before = yield* rig.read;
        const warm = rig.actors.length;
        const priorOffers = rig.offers.length;
        let accepted: RequestId | undefined;
        rig.controls.beforeOffer = (actor) => {
          const subscription = actor.subscribe((snapshot) => {
            if (snapshot.matches("working")) {
              accepted = snapshot.context.write.id;
              subscription.unsubscribe();
              actor.stop();
            }
          });
        };

        const asked = yield* Effect.forkChild(rig.ask(1).pipe(Effect.flip));
        yield* rig.entered.await;
        yield* drained;
        assert.ok(
          accepted,
          "writer published its accepted ID before losing the receipt"
        );
        assert.equal(accepted, rig.offers.at(-1)?.id);
        const result = asked.pollUnsafe();
        assert.ok(
          result && Exit.isSuccess(result),
          "admitted stop settled without an answer"
        );
        assert.ok(Schema.is(WriterStopped)(result.value));
        assert.equal(
          yield* rig.read,
          before,
          "caller cannot infer the stored outcome from the stop"
        );

        rig.controls.beforeOffer = () => {};

        yield* rig.release.open;
        assert.equal(
          yield* rig.ask(0),
          before + Number(commit),
          "later caller reads actual committed bytes"
        );
        assert.equal(
          rig.actors.length,
          warm + (warm ? 1 : 2),
          "only the read-back may hydrate a successor"
        );
        assert.equal(
          rig.offers.length,
          priorOffers + 2,
          "one offer for the stopped write and one for read-back"
        );
      }
    })
  );
});

test("cancelling an admitted ask contacts its writer and lets the pending commit precede the next write", async () => {
  await run((rig) =>
    Effect.gen(function* cancelled() {
      rig.controls.hold = true;
      const asked = yield* Effect.forkChild(rig.ask(1));
      yield* rig.entered.await;
      const actor = rig.actors.at(-1);
      const offer = rig.offers.at(-1);
      assert.ok(actor && offer);
      yield* drained;
      yield* Fiber.interrupt(asked);
      yield* drained;
      assert.equal(
        actor.getSnapshot().context.cancelled,
        offer.id,
        "writer got the exact cancelled request"
      );
      assert.ok(actor.getSnapshot().hasTag("busy"));
      assert.ok(Exit.hasInterrupts(yield* Fiber.await(asked)));

      const next = yield* Effect.forkChild(rig.ask(10));
      yield* drained;
      assert.equal(next.pollUnsafe(), undefined);
      assert.deepEqual(
        rig.offers,
        [offer],
        "no next offer before the cancelled commit finishes"
      );
      assert.equal(yield* rig.read, 0);
      yield* rig.release.open;
      assert.equal(yield* Fiber.join(next), 11);
      assert.deepEqual(
        rig.late,
        [false],
        "cancelled caller's reply slot was forgotten"
      );
      assert.equal(yield* rig.read, 11);
    })
  );
});

const dismissOffer = (actor: EffectActor<typeof writer>, stop: boolean) => {
  const { ignored } = actor.getSnapshot().context;
  actor.send({ type: "PAUSE" });

  const subscription = actor.subscribe((snapshot) => {
    if (snapshot.context.ignored > ignored) {
      subscription.unsubscribe();

      if (stop) {
        actor.stop();
      } else {
        actor.send({ type: "RESUME" });
      }
    }
  });
};

test("busy offers exhaust at three, while a pre-admission stop allows exactly one replacement", async () => {
  await run((rig) =>
    Effect.gen(function* limits() {
      rig.controls.beforeOffer = (actor) => {
        dismissOffer(actor, false);
      };

      const refused = yield* rig.ask(2).pipe(Effect.flip);
      assert.ok(Schema.is(NotAdmitted)(refused));
      assert.equal(rig.offers.length, 3);
      assert.deepEqual(
        rig.offers.map(({ id, writer: ordinal }) => [id, ordinal]),
        [
          [refused.requestId, 1],
          [refused.requestId, 1],
          [refused.requestId, 1],
        ]
      );
      const actor = rig.actors.at(-1);
      assert.ok(actor);
      yield* waitFor(actor, (snapshot) => snapshot.matches("idle"));

      rig.controls.beforeOffer = (candidate) => {
        dismissOffer(candidate, true);
      };

      const stopped = yield* rig.ask(3).pipe(Effect.flip);
      assert.ok(Schema.is(WriterStopped)(stopped));
      const replacement = rig.offers.slice(3);
      assert.equal(
        replacement.length,
        2,
        "one replacement in spite of two stopped receipts"
      );
      assert.deepEqual(
        replacement.map((offer) => offer.writer),
        [1, 2],
        "a stopped writer is never offered again"
      );
      assert.equal(
        replacement[0]?.id,
        replacement[1]?.id,
        "same request after rehydration"
      );
      assert.equal(yield* rig.read, 0);
    })
  );
});

test("a queued request whose Pump stops still gets its own replacement after a pre-admission stop", async () => {
  await run((rig) =>
    Effect.gen(function* requeueThenRehydrate() {
      rig.controls.hold = true;
      rig.controls.commit = false;
      const blocker = yield* Effect.forkChild(rig.ask(1).pipe(Effect.flip));
      yield* rig.entered.await;
      yield* drained;
      const incumbent = rig.actors.at(-1);
      assert.ok(incumbent);
      rig.controls.beforeOffer = (actor) => {
        if (rig.actors.length === 2) {
          dismissOffer(actor, true);
        }
      };

      const queued = yield* Effect.forkChild(Effect.result(rig.ask(10)));
      yield* drained;
      assert.equal(
        rig.offers.length,
        1,
        "queued ask has not been offered to the incumbent"
      );
      incumbent.stop();
      yield* rig.release.open;
      assert.ok(Schema.is(WriterStopped)(yield* Fiber.join(blocker)));
      const answer = yield* Fiber.join(queued);
      assert.ok(
        Result.isSuccess(answer),
        "a prior requeue did not spend the rehydrate"
      );
      assert.equal(answer.success, 10);
      const attempts = rig.offers.slice(1);
      assert.deepEqual(
        attempts.map((offer) => offer.writer),
        [2, 3]
      );
      assert.equal(attempts[0]?.id, attempts[1]?.id);
      assert.equal(yield* rig.read, 10);
    })
  );
});

test("after a pre-admission rehydrate, the same request retains all three requeues", async () => {
  await run((rig) =>
    Effect.gen(function* rehydrateThenRequeue() {
      rig.controls.beforeOffer = (actor) => {
        if (rig.actors.length === 1) {
          dismissOffer(actor, true);
        }
      };

      rig.controls.holdClaim = (ordinal) => ordinal >= 2 && ordinal <= 4;

      const asked = yield* Effect.forkChild(Effect.result(rig.ask(10)));

      for (const ordinal of [2, 3, 4]) {
        assert.equal(
          yield* Effect.raceFirst(
            Queue.take(rig.claiming),
            Fiber.await(asked).pipe(Effect.as(null))
          ),
          ordinal,
          "the caller reached the next claim before settling"
        );
        // A close during claiming requeues the enrolled request without hydrating a writer.
        yield* drained;
        yield* rig.evict;
      }

      const answer = yield* Fiber.join(asked);
      assert.deepEqual(
        { answer, attempts: rig.claimsStarted() },
        { answer: Result.succeed(10), attempts: 5 },
        "rehydrating did not spend any of the three requeues"
      );
      assert.equal(
        rig.actors.length,
        2,
        "only the first and last attempts hydrate"
      );
      assert.deepEqual(
        rig.offers.map((offer) => offer.writer),
        [1, 2],
        "the three intermediate Pumps stopped before offering the request"
      );
      assert.equal(rig.offers[0]?.id, rig.offers[1]?.id);
      assert.equal(yield* rig.read, 10);
    })
  );
});
