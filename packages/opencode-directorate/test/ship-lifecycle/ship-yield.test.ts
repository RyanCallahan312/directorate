// A Ship being stopped (a handover, an eviction, a drain) finishes the job in hand and takes up nothing more; what its
// inbox still holds, every host event or hook it admitted and never took up, is handed to its next writer, which takes
// it up first. For each kind of event a ship's inbox can hold, a ship stopped with that event still queued and the
// successor it hands over to end in the same state as a ship that applied the event itself.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import type { Plugin } from "@opencode/plugin/effect";
import { createEffectActor, sendAndAwait, waitFor } from "@xstate/effect";
import { Deferred, Effect, Exit, Fiber, Layer, Schema, Scope } from "effect";
import type { Context } from "effect";
import { TestClock } from "effect/testing";

import { platformLayer } from "../../src/composition.ts";
import {
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import { Host, RequestIdSchema } from "../../src/platform/platform.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { ReviewDoor } from "../../src/seal/seal.ts";
import { ShipIdSchema } from "../../src/workflow/review/ship-link.ts";
import { ShipIdentity } from "../../src/workflow/ship/effect/identity.ts";
import { shipCapabilities } from "../../src/workflow/ship/logic.ts";
import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import {
  awaitShipStopped,
  handover,
  handoverOfWriter,
  writerReaders,
} from "../../src/workflow/ship/machine/selectors.ts";
import type { Handover } from "../../src/workflow/ship/protocol.ts";
import type { BootId } from "../../src/workflow/ship/run.ts";
import {
  delivered,
  enqueued,
  ReviewStep,
  ShipState,
  startShip,
  toStored,
} from "../../src/workflow/ship/state.ts";
import { state as stateDir, stateConfig } from "../harness.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const LEAD = SessionIdSchema.make("ses_yield-lead");
const CHILD = SessionIdSchema.make("ses_yield-child");
const SHIP = ShipIdSchema.make("4a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d");
const INPUT = MessageIdSchema.make("msg_yield-input");
const NOTICE = MessageIdSchema.make("msg_yield-notice");
const SHIP_KEY = `ship:${LEAD}`;

/** A host whose plugin storage is a map, and whose reads the test can hold: nothing else of it is reached. */
const fakeHost = () => {
  const values = new Map<string, Schema.Json>();
  let held: Deferred.Deferred<true> | undefined;
  const reading = Deferred.makeUnsafe<true>();

  // SAFETY: the Ship actor reaches only the host's storage and location here.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: stateDir },
    storage: {
      get: (key: string) =>
        Effect.suspend(() => {
          const wait = held;
          held = undefined;

          return wait === undefined
            ? Effect.void
            : Deferred.succeed(reading, true).pipe(
                Effect.andThen(Deferred.await(wait))
              );
        }).pipe(
          Effect.andThen(Effect.sync(() => structuredClone(values.get(key))))
        ),
      remove: (key: string) =>
        Effect.sync(() => {
          values.delete(key);
        }),
      scan: () => Effect.succeed({ entries: [] }),
      set: (key: string, value: Schema.Json) =>
        Effect.sync(() => {
          values.set(key, structuredClone(value));
        }),
    },
  });

  return {
    /** Holds the next storage read until the gate it hands back is released. */
    holdRead: () => {
      const gate = Deferred.makeUnsafe<true>();
      held = gate;

      return gate;
    },
    host,
    reading,
    values,
  };
};

type Fake = ReturnType<typeof fakeHost>;

type Services = Context.Context<Layer.Success<typeof shipCapabilities> | Host>;

/** A Ship desk over `fake`'s host, on the test clock. */
const withDesk = <A>(
  fake: Fake,
  body: (services: Services) => Effect.Effect<A, unknown, Scope.Scope>
) =>
  runPromise(
    Effect.gen(function* desk() {
      const services = yield* Layer.build(
        shipCapabilities.pipe(
          // SAFETY: none of these jobs reaches a review.
          Layer.provideMerge(
            Layer.succeed(
              ReviewDoor,
              Object.create(null) as ReviewDoor["Service"]
            )
          ),
          Layer.provideMerge(Layer.succeed(Host, fake.host)),
          Layer.provideMerge(platformLayer),
          Layer.provide(stateConfig)
        )
      );

      return yield* body(services);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );

/** A Ship actor for the stored ship, as the Office starts one, with what its last writer handed over. */
const startActor = (
  services: Services,
  values: Map<string, Schema.Json>,
  handed: Handover
) =>
  Effect.gen(function* starting() {
    const { run } = yield* ShipIdentity;
    const raw = values.get(SHIP_KEY);

    return yield* createEffectActor(shipMachine, {
      input: {
        attaching: false,
        handed,
        owed: false,
        owned: raw !== undefined,
        run,
        sessionID: LEAD,
        ship:
          raw === undefined
            ? undefined
            : yield* Schema.decodeUnknownEffect(ShipState)(raw),
      },
    });
  }).pipe(Effect.provideContext(services));

type ShipActor = Effect.Success<ReturnType<typeof startActor>>;

const request = (name: string) => RequestIdSchema.make(`yield-${name}`);

test("the Ship handover selectors, by snapshot and by writer, replay a held hook only on a forced stop and keep queued work in either case", async () => {
  const stop = (force: boolean) => {
    const fake = fakeHost();

    return withDesk(fake, (services) =>
      Effect.gen(function* stopWhileLoading() {
        const result = yield* Deferred.make<ReturnType<typeof handover>>();
        const early = yield* Deferred.make<ReturnType<typeof handover>>();

        yield* Effect.scoped(
          Effect.gen(function* startAndStop() {
            const actor = yield* startActor(services, fake.values, {
              inbox: [],
              kinds: { [INPUT]: "user" },
            });

            const held = fake.holdRead();

            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                const projected = handoverOfWriter(actor);

                assert.deepEqual(projected, handover(actor.getSnapshot()));

                return projected;
              }).pipe(
                Effect.flatMap((value) => Deferred.succeed(result, value))
              )
            );
            yield* Deferred.succeed(early, handoverOfWriter(actor));
            yield* sendAndAwait(actor, {
              requestId: request("held"),
              type: "MOVED",
            });
            yield* Deferred.await(fake.reading);
            yield* sendAndAwait(actor, { type: "YIELD" });
            yield* sendAndAwait(actor, {
              requestId: request("queued"),
              seen: {},
              type: "IDLE",
            });

            if (!force) {
              yield* Deferred.succeed(held, true);
              yield* waitFor(actor, (snapshot) => snapshot.matches("yielded"));
            }
          })
        );

        return {
          early: yield* Deferred.await(early),
          late: yield* Deferred.await(result),
        };
      })
    );
  };

  const { early, late: forced } = await stop(true);
  const { late: graceful } = await stop(false);

  assert.deepEqual(early, {
    owesReconcile: false,
    payload: { inbox: [], kinds: { [INPUT]: "user" } },
  });
  assert.notDeepEqual(
    early,
    forced,
    "the writer's handover is sampled when the finalizer runs, not when the actor started"
  );

  assert.equal(forced.owesReconcile, false);
  assert.equal(graceful.owesReconcile, false);
  assert.equal(forced.payload.inbox.length, 2);
  assert.ok(forced.payload.inbox.every((job) => job.requestId === undefined));
  assert.deepEqual(graceful.payload, {
    inbox: forced.payload.inbox.slice(1),
    kinds: { [INPUT]: "user" },
  });
});

/** No handover: a ship its last writer left nothing. */
const nothingHanded: Handover = { inbox: [], kinds: {} };

/** Waits until the actor rests with nothing queued or due, or has ended. */
const rests = (actor: ShipActor) =>
  waitFor(
    actor,
    (snapshot) =>
      snapshot.status !== "active" ||
      (snapshot.matches({ live: { progress: "resting" } }) &&
        snapshot.context.inbox.length === 0 &&
        !snapshot.context.due.reconcile)
  ).pipe(Effect.ignore);

// An immediate start reaches waitFor's synchronous subscription before returning the fiber.
const waitOn = (actor: ShipActor) =>
  Effect.forkChild(awaitShipStopped(actor), { startImmediately: true });

test("awaiting a Ship writer's stop outlasts its rest and ends when it stops, at a yield or at its scope's close", async () => {
  const fake = fakeHost();

  const outcome = await withDesk(fake, (services) =>
    Effect.gen(function* stopping() {
      const yielded = yield* startActor(services, fake.values, nothingHanded);

      yield* rests(yielded);
      yield* writerReaders.idle(yielded);

      const waiting = yield* waitOn(yielded);

      assert.equal(
        waiting.pollUnsafe(),
        undefined,
        "a resting writer is not stopped"
      );

      yield* sendAndAwait(yielded, { type: "YIELD" });
      const afterYield = yield* Fiber.await(waiting);

      const live = yield* startActor(services, fake.values, nothingHanded);
      const abandoned = yield* waitOn(live);

      assert.equal(
        abandoned.pollUnsafe(),
        undefined,
        "waiting before interruption"
      );

      yield* Fiber.interrupt(abandoned);

      const parent = yield* Scope.Scope;
      const scope = yield* Scope.fork(parent);

      const closed = yield* startActor(
        services,
        fake.values,
        nothingHanded
      ).pipe(Scope.provide(scope));

      const closing = yield* waitOn(closed);

      assert.equal(
        closing.pollUnsafe(),
        undefined,
        "waiting before scope close"
      );

      yield* Scope.close(scope, Exit.void);

      const afterClose = yield* Fiber.await(closing);

      assert.equal(
        writerReaders.running(closed),
        false,
        "the scope stopped the writer"
      );

      const alreadyStopped = yield* waitOn(closed);

      return {
        afterClose,
        afterYield,
        alreadyStopped: alreadyStopped.pollUnsafe(),
        interrupted: yield* Fiber.await(abandoned),
        interruptedWriterRunning: writerReaders.running(live),
        yieldedRunning: writerReaders.running(yielded),
      };
    })
  );

  assert.ok(Exit.isSuccess(outcome.afterYield));
  assert.equal(outcome.yieldedRunning, false);
  assert.ok(Exit.isSuccess(outcome.afterClose));
  assert.deepEqual(outcome.alreadyStopped, Exit.void);
  assert.ok(Exit.hasInterrupts(outcome.interrupted));
  assert.equal(outcome.interruptedWriterRunning, true);
});

/** The ship as stored, or none. */
const stored = (values: Map<string, Schema.Json>) =>
  values.has(SHIP_KEY) ? JSON.stringify(values.get(SHIP_KEY)) : "none";

type ShipEvent = Parameters<ShipActor["send"]>[0];

/** The ship's own input, delivered: its turn runs. */
const activeShip = (location: string, boot: BootId, pid: number) =>
  delivered(
    enqueued(
      startShip({
        boot,
        id: SHIP,
        location,
        pid,
        request: "",
        startedAt: EpochMillis.make(0),
        step: ReviewStep.make({}),
      }),
      { continuation: false, id: INPUT },
      false
    ),
    INPUT,
    EpochMillis.make(1000)
  );

/** The ship's own input, still queued. */
const waitingShip = (location: string, boot: BootId, pid: number) =>
  enqueued(
    startShip({
      boot,
      id: SHIP,
      location,
      pid,
      request: "",
      startedAt: EpochMillis.make(0),
      step: ReviewStep.make({}),
    }),
    { continuation: false, id: INPUT },
    false
  );

/** Every kind of event a ship's inbox holds, each with the ship it acts on and what it changes there. */
const kinds: readonly {
  readonly name: string;
  readonly ship: typeof activeShip;
  readonly event: ShipEvent;
}[] = [
  {
    event: {
      id: NOTICE,
      kind: { child: CHILD },
      requestId: request("enqueued"),
      type: "ENQUEUED",
    },
    name: "ENQUEUED (a subagent's notice queued)",
    ship: activeShip,
  },
  {
    event: {
      requestId: request("idle"),
      seen: { [CHILD]: EpochMillis.make(2000) },
      type: "IDLE",
    },
    name: "IDLE (background subagents seen)",
    ship: activeShip,
  },
  {
    event: { requestId: request("moved"), type: "MOVED" },
    name: "MOVED (the session moved elsewhere)",
    ship: activeShip,
  },
  {
    event: {
      at: EpochMillis.make(1500),
      delivered: false,
      id: INPUT,
      requestId: request("settled"),
      type: "SETTLED",
    },
    name: "SETTLED (its queued input cancelled)",
    ship: waitingShip,
  },
  {
    event: {
      at: EpochMillis.make(2000),
      reason: "The session failed: the turn broke",
      requestId: request("terminal"),
      type: "TERMINAL",
    },
    name: "TERMINAL (its turn failed)",
    ship: activeShip,
  },
  {
    event: { requestId: request("deleted"), type: "DELETED" },
    name: "DELETED (the session deleted)",
    ship: activeShip,
  },
];

for (const kind of kinds) {
  test(`a ship stopped with ${kind.name} still queued hands it to its successor, which ends as if it had been applied`, () => {
    const fake = fakeHost();

    return withDesk(fake, (services) =>
      Effect.gen(function* handedOver() {
        const { run } = yield* ShipIdentity.pipe(
          Effect.provideContext(services)
        );

        const base = toStored(kind.ship(run.location, run.boot, run.pid));

        // The control: a ship that applies the event itself.
        fake.values.set(SHIP_KEY, base);

        const applied = yield* startActor(services, fake.values, nothingHanded);

        yield* sendAndAwait(applied, kind.event);
        yield* rests(applied);

        const expected = stored(fake.values);

        assert.notEqual(expected, JSON.stringify(base), "the event matters");

        // A ship busy with a job (its read held) hears it is being stopped, and admits the event meanwhile.
        fake.values.set(SHIP_KEY, base);

        const stopping = yield* startActor(
          services,
          fake.values,
          nothingHanded
        );

        const read = fake.holdRead();

        yield* sendAndAwait(stopping, {
          requestId: request("busy"),
          seen: {},
          type: "IDLE",
        });
        yield* Deferred.await(fake.reading);
        yield* sendAndAwait(stopping, { type: "YIELD" });
        yield* sendAndAwait(stopping, kind.event);
        yield* Deferred.succeed(read, true);

        yield* waitFor(stopping, (snapshot) =>
          snapshot.matches("yielded")
        ).pipe(Effect.ignore);

        const last = stopping.getSnapshot();

        assert.ok(last.matches("yielded"), "it stopped at rest");
        assert.equal(
          stored(fake.values),
          JSON.stringify(base),
          "it did not apply the event"
        );

        const { owesReconcile, payload: handed } = handover(last);

        assert.equal(handed.inbox.length, 1, "the event is handed over");
        assert.equal(owesReconcile, false);

        // Its successor takes the event up first, and ends as the control did.
        const successor = yield* startActor(services, fake.values, handed);

        yield* rests(successor);
        assert.equal(stored(fake.values), expected);
      })
    );
  });
}
