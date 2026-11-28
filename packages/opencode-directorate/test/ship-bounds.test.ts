// The Ship actor's bounded waits (Invariant W; plan §8): no wait on plugin storage or on the review inside an
// uninterruptible region holds the actor's close. An attach writes its intent, asks the review to stamp the seal
// interruptibly, then writes its outcome; a stop between the two is repaired on restore from the review's own record
// (the seal stamped for this ship joins the chain, anything else pauses), never by stamping the review again. A
// plugin-storage write OpenCode holds is waited for at most its deadline: the job fails without assuming the write, the
// write still lands in order, and the next actor reads it. Each test runs the actor over a fake host whose storage and
// review the test holds, on the test clock, with every root in the harness's temporary directory.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import type { Plugin } from "@opencode/plugin/effect";
import { createEffectActor, sendAndAwait, waitFor } from "@xstate/effect";
import { Deferred, Effect, Exit, Layer, Option, Schema, Scope } from "effect";
import type { Context } from "effect";
import { TestClock } from "effect/testing";

import { platformLayer } from "../src/index.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import {
  Host,
  processLock,
  RequestIdSchema,
} from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import type { Revision, Writer } from "../src/seal/door.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import type { SealId } from "../src/seal/seal-id.ts";
import { Sessions } from "../src/seal/seal.ts";
import type { DoorReview } from "../src/seal/seal.ts";
import { ShipIdSchema } from "../src/workflow/review/ship-link.ts";
import { shipMachine } from "../src/workflow/ship/actor.ts";
import { ShipDesk } from "../src/workflow/ship/logic.ts";
import {
  paused,
  ReviewStep,
  ShipState,
  started,
  toStored,
} from "../src/workflow/ship/state.ts";
import { AttachIntent } from "../src/workflow/ship/storage.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { state as stateDir, stateConfig } from "./harness.ts";
import { expectWarnings, runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const LEAD = SessionIdSchema.make("ses_bounds-lead");
const SHIP = ShipIdSchema.make("6f0c2b1e-3d4a-4c5b-9e8f-7a6b5c4d3e2f");

/** Each test's seal: the state root is shared by the file's tests. */
let SEAL = SealIdSchema.make("directorate-20261128090000-b0a700");
let sealed = 0;

const SHIP_KEY = `ship:${LEAD}`;
const INTENT_KEY = `ship-attach:${LEAD}`;

/**
 * A host whose plugin storage the test can hold, key by key, and read; nothing else of it is reached. `hold(key)` holds
 * every later write of `key` until `release` is called.
 */
const fakeHost = () => {
  const values = new Map<string, Schema.Json>();
  let held: { key: string; release: Deferred.Deferred<true> } | undefined;
  const entered = Deferred.makeUnsafe<true>();

  // SAFETY: the Ship actor reaches only the host's storage and location here.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: stateDir },
    storage: {
      get: (key: string) => Effect.sync(() => structuredClone(values.get(key))),
      remove: (key: string) =>
        Effect.sync(() => {
          values.delete(key);
        }),
      scan: () => Effect.succeed({ entries: [] }),
      set: (key: string, value: Schema.Json) =>
        Effect.suspend(() =>
          held?.key === key
            ? Deferred.succeed(entered, true).pipe(
                Effect.andThen(Deferred.await(held.release))
              )
            : Effect.void
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              values.set(key, structuredClone(value));
            })
          )
        ),
    },
  });

  return {
    entered,
    hold: (key: string) => {
      const release = Deferred.makeUnsafe<true>();
      held = { key, release };

      return release;
    },
    host,
    values,
  };
};

/**
 * The review's door as the ship's stamp reaches it: `answer` runs in place of the review's work (held, or recording the
 * stamp), and `asked` counts the stamps the ship asked for.
 */
const fakeReview = (answer: () => Effect.Effect<void>) => {
  const asked: string[] = [];

  // SAFETY: the ship stamp's transition reads only the review's seal.
  const review = Object.assign(Object.create(null) as DoorReview, {
    seal: bareSeal({}),
  });

  const sessions = Sessions.of({
    // SAFETY: the Ship desk uses only the door's `mutate`, through the review's ship stamp.
    ...(Object.create(null) as Sessions["Service"]),
    mutate: <T extends Revision<unknown>, E, R>(
      seal: SealId,
      _writer: Writer,
      transition: (door: DoorReview) => Effect.Effect<T, E, R>
    ) =>
      Effect.sync(() => asked.push(seal)).pipe(
        Effect.andThen(answer()),
        Effect.andThen(transition(review)),
        Effect.map((revised) => revised.out)
      ),
  });

  return { asked, sessions };
};

type Services = Context.Context<ShipDesk | Records>;

/** Runs `body` with a Ship desk over `host` and `sessions`, on the test clock, its seal stored as `seal.json`. */
const withDesk = (
  host: Plugin.Context,
  sessions: Sessions["Service"],
  body: (services: Services) => Effect.Effect<void, unknown>
) =>
  runPromise(
    Effect.gen(function* desk() {
      sealed += 1;
      SEAL = SealIdSchema.make(
        `directorate-20261128090000-b0a7${sealed.toString(16).padStart(2, "0")}`
      );

      const services = yield* Layer.build(
        ShipDesk.layer.pipe(
          Layer.provideMerge(Layer.succeed(Sessions, sessions)),
          Layer.provideMerge(Layer.succeed(Host, host)),
          Layer.provideMerge(platformLayer),
          Layer.provide(stateConfig)
        )
      );

      yield* Records.use((store) =>
        store.create(
          SEAL,
          store.saveBoth(
            bareSeal({ id: SEAL, ownerSession: LEAD }),
            emptyLedger
          )
        )
      ).pipe(Effect.provideContext(services));

      yield* body(services);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );

/** A paused ship of the desk's location still at its first review, so a kickoff seal may join it. */
const pausedShip = (location: string, boot: string, pid: number) =>
  paused(
    started({
      boot,
      id: SHIP,
      location,
      pid,
      request: "",
      startedAt: 0,
      step: ReviewStep.make({}),
    }),
    "Paused by the user."
  );

/** Starts a Ship actor for the stored ship in a Scope of its own, as the Office would, and that Scope. */
const startActor = (services: Services, values: Map<string, Schema.Json>) =>
  Effect.gen(function* starting() {
    const desk = yield* ShipDesk;
    const raw = values.get(SHIP_KEY);
    const scope = yield* Scope.make();

    const ship =
      raw === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(ShipState)(raw);

    const actor = yield* createEffectActor(shipMachine, {
      input: {
        attaching: values.has(INTENT_KEY),
        owned: raw !== undefined,
        run: { boot: desk.boot, location: desk.location, pid: desk.pid },
        sessionID: LEAD,
        ship,
      },
    }).pipe(Effect.provideService(Scope.Scope, scope));

    return { actor, scope };
  }).pipe(Effect.provideContext(services));

const storedShip = (values: Map<string, Schema.Json>) =>
  Schema.decodeUnknownSync(ShipState)(values.get(SHIP_KEY));

/** Stores the ship, then sends its actor the kickoff seal, as the Liaison's binding would. */
const sealedKickoff = (services: Services, values: Map<string, Schema.Json>) =>
  Effect.gen(function* kickoff() {
    const desk = yield* ShipDesk;

    values.set(
      SHIP_KEY,
      toStored(pausedShip(desk.location, desk.boot, desk.pid))
    );

    const launched = yield* startActor(services, values);

    yield* sendAndAwait(launched.actor, {
      recheckOf: undefined,
      requestId: RequestIdSchema.make("kickoff"),
      scope: undefined,
      seal: SEAL,
      ship: SHIP,
      type: "SEALED",
    });

    return launched;
  }).pipe(Effect.provideContext(services));

/** The review commits the stamp after all, as a review whose cancel came too late would. */
const reviewStamps = (services: Services) =>
  Records.use((store) =>
    store
      .load(SEAL)
      .pipe(Effect.flatMap((seal) => store.save(seal.withShip(SHIP))))
  ).pipe(Effect.provideContext(services));

/** Waits until the actor rests with nothing queued or due. */
const rests = (actor: Effect.Success<ReturnType<typeof startActor>>["actor"]) =>
  waitFor(
    actor,
    (snapshot) =>
      snapshot.matches({ live: { progress: "resting" } }) &&
      snapshot.context.inbox.length === 0 &&
      !snapshot.context.due.reconcile
  );

test(
  "an attach whose review never answers does not hold the actor's close; the restored ship finds the late stamp and adds the seal",
  { timeout: 10_000 },
  () => {
    const fake = fakeHost();
    const asked = Deferred.makeUnsafe<true>();

    const review = fakeReview(() =>
      Deferred.succeed(asked, true).pipe(Effect.andThen(Effect.never))
    );

    return withDesk(fake.host, review.sessions, (services) =>
      Effect.gen(function* wedgedReview() {
        const { scope } = yield* sealedKickoff(services, fake.values);
        yield* Deferred.await(asked);

        // The intent was stored before the review was asked.
        assert.deepEqual(
          yield* Schema.decodeUnknownEffect(AttachIntent)(
            fake.values.get(INTENT_KEY)
          ),
          AttachIntent.make({ seal: SEAL })
        );

        // The close stops the ask at once: no time passes on the test clock.
        yield* Scope.close(scope, Exit.void);
        assert.deepEqual(storedShip(fake.values).chain, [], "nothing adopted");

        // The review committed the stamp after all; the restored ship repairs the attach from its record.
        yield* reviewStamps(services);
        const restored = yield* startActor(services, fake.values);
        yield* rests(restored.actor);

        assert.deepEqual(storedShip(fake.values).chain, [SEAL]);
        assert.equal(storedShip(fake.values).status, "paused");
        assert.equal(fake.values.has(INTENT_KEY), false, "the intent is gone");
        assert.equal(review.asked.length, 1, "the review was never re-stamped");

        yield* Scope.close(restored.scope, Exit.void);
      })
    );
  }
);

test(
  "an attach a stop cut short before the review stamped pauses the restored ship with why, and never stamps the review again",
  { timeout: 10_000 },
  () => {
    expectWarnings(
      /could not recover ship in ses_bounds-lead: .*did not join it: The Directorate stopped before the review recorded the ship/u
    );

    const fake = fakeHost();
    const asked = Deferred.makeUnsafe<true>();

    const review = fakeReview(() =>
      Deferred.succeed(asked, true).pipe(Effect.andThen(Effect.never))
    );

    return withDesk(fake.host, review.sessions, (services) =>
      Effect.gen(function* neverStamped() {
        const { scope } = yield* sealedKickoff(services, fake.values);
        yield* Deferred.await(asked);
        yield* Scope.close(scope, Exit.void);

        const restored = yield* startActor(services, fake.values);
        yield* rests(restored.actor);

        const ship = storedShip(fake.values);

        assert.deepEqual(ship.chain, []);
        assert.match(ship.reason, /did not join it/u);
        assert.equal(fake.values.has(INTENT_KEY), false, "the intent is gone");
        assert.equal(review.asked.length, 1, "the review was never re-stamped");

        yield* Scope.close(restored.scope, Exit.void);
      })
    );
  }
);

test(
  "an attach whose review does not answer within its deadline reads the review's record: the stamp it finds joins the chain",
  { timeout: 10_000 },
  () => {
    const fake = fakeHost();
    const asked = Deferred.makeUnsafe<true>();
    let services: Services | undefined;

    // The review commits the stamp, then never answers: the answer was lost on its way.
    const review = fakeReview(() =>
      Effect.suspend(() =>
        services ? reviewStamps(services).pipe(Effect.orDie) : Effect.void
      ).pipe(
        Effect.andThen(Deferred.succeed(asked, true)),
        Effect.andThen(Effect.never)
      )
    );

    return withDesk(fake.host, review.sessions, (built) =>
      Effect.gen(function* lateAnswer() {
        services = built;
        const { actor, scope } = yield* sealedKickoff(built, fake.values);
        yield* Deferred.await(asked);

        yield* TestClock.adjust("30 seconds");
        yield* rests(actor);

        assert.deepEqual(storedShip(fake.values).chain, [SEAL]);
        assert.equal(fake.values.has(INTENT_KEY), false);

        yield* Scope.close(scope, Exit.void);
      })
    );
  }
);

test(
  "a plugin-storage write OpenCode holds fails its job at the deadline without being assumed, never holds the actor's close, and lands in order",
  { timeout: 10_000 },
  () => {
    expectWarnings(
      /could not associate seal with ship: .*plugin storage did not answer within 10 seconds/u
    );

    const fake = fakeHost();
    const review = fakeReview(() => Effect.void);

    return withDesk(fake.host, review.sessions, (services) =>
      Effect.gen(function* wedgedStorage() {
        const permits = yield* processLock("ship");
        const release = fake.hold(SHIP_KEY);
        const { actor, scope } = yield* sealedKickoff(services, fake.values);
        yield* Deferred.await(fake.entered);

        // The deadline passes: the job fails, adopting nothing, and the actor rests again.
        yield* TestClock.adjust("10 seconds");
        yield* rests(actor);
        assert.equal(actor.getSnapshot().context.ship?.chain.length, 0);

        // The held write still owns the session's permit: no later write can land before it.
        assert.equal(yield* permits.size, 1);

        // The close does not wait for it either.
        yield* Scope.close(scope, Exit.void);

        // Once OpenCode answers, the write lands, and the attach's intent goes with it, in order.
        yield* Deferred.succeed(release, true);
        yield* Effect.yieldNow;

        while ((yield* permits.size) > 0) {
          yield* Effect.yieldNow;
        }

        assert.deepEqual(storedShip(fake.values).chain, [SEAL]);
        assert.equal(fake.values.has(INTENT_KEY), false);

        // The next actor reads what landed.
        const restored = yield* startActor(services, fake.values);
        yield* rests(restored.actor);
        assert.deepEqual(restored.actor.getSnapshot().context.ship?.chain, [
          SEAL,
        ]);

        yield* Scope.close(restored.scope, Exit.void);
      })
    );
  }
);

test("the attach intent is stored as one seal id under ship-attach:<session>", () => {
  const encoded = Schema.encodeSync(AttachIntent)(
    AttachIntent.make({ seal: SEAL })
  );

  assert.deepEqual(encoded, { seal: SEAL });
  assert.equal(
    Option.getOrUndefined(
      Schema.decodeUnknownOption(AttachIntent)({ extra: 1, seal: SEAL })
    )?.seal,
    SEAL
  );
});
