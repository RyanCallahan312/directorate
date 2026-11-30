// One rule for the tap's shares of a host event (plan §2.3, audit N2): a share is done once what the event carries is
// committed or durably on its way to its aggregate (admitted into the Ship actor's inbox; queued on the review, which
// reconciles if the write fails later), and fails otherwise, so the Station marks exactly that aggregate to reconcile
// from the host's record. A ship that cannot be brought up within the hook deadline is reconciled once it can be; a
// review whose write fails while the tap waits, whatever the failure, is marked by the Station, not by the write; and a
// write the tap stopped waiting for marks its review itself if it fails later.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { Plugin } from "@opencode/plugin/effect";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  PubSub,
  Schema,
  Scope,
  Stream,
} from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import {
  applySessionEvent,
  isSessionEvent,
  sealsTouched,
} from "../src/feature/dispatch/dispatch.ts";
import type { SessionEvent } from "../src/feature/dispatch/dispatch.ts";
import { ActivationIdSchema } from "../src/platform/activation-id.ts";
import { reviewClaim, shipClaim } from "../src/platform/claims.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import {
  AskTimedOut,
  ClaimContested,
  Mailroom,
  MailroomClosed,
  NotAdmitted,
  WriterStopped,
} from "../src/platform/mailroom.ts";
import type { MailroomError } from "../src/platform/mailroom.ts";
import { oweEvent, takeOwed } from "../src/platform/owed-events.ts";
import { Host } from "../src/platform/platform.ts";
import { RequestIdSchema } from "../src/platform/reply-channel.ts";
import {
  Leased,
  Station,
  StationDuties,
  stationDuties,
  TappedAt,
} from "../src/platform/station.ts";
import type { HostEvent } from "../src/platform/station.ts";
import { Records } from "../src/records/records.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import type { SealId } from "../src/seal/seal-id.ts";
import { Sessions } from "../src/seal/seal.ts";
import { ShipState } from "../src/workflow/ship/state.ts";
import {
  harness,
  present,
  repo,
  sealOf,
  settleOnClock,
  settled,
  secondsToSettle,
  storage,
} from "./harness.ts";
import type { Harness } from "./harness.ts";
import { expectWarnings, runPromise, verifyLogs } from "./logs.ts";
import { useProcessClaims, writerCapabilities } from "./process-claims.ts";
import type { ProcessClaims } from "./process-claims.ts";

afterEach(verifyLogs);

const shipOf = (sessionID: string) =>
  Schema.decodeUnknownSync(ShipState)(
    present(storage.get(`ship:${sessionID}`))
  );

/** Runs `effect` on the process-wide Claims table, as another activation would. */
const onClaims = <A>(effect: (claims: ProcessClaims) => Effect.Effect<A>) =>
  runPromise(useProcessClaims(effect).pipe(Effect.provide(writerCapabilities)));

const settlesWithin = (promise: Promise<unknown>, millis = 500) =>
  Promise.race([
    promise.then(
      () => "settled",
      () => "settled"
    ),
    delay(millis, "pending"),
  ]);

/** Runs `body` with activations on the test clock: `load` builds one, `adjust` moves the clock. */
const onTestClock = (
  body: (clock: {
    readonly adjust: (duration: Duration.Input) => Promise<void>;
    readonly load: () => Promise<Harness>;
  }) => Promise<void>
) =>
  runPromise(
    Effect.gen(function* testClock() {
      yield* TestClock.setTime(Date.now());
      const context = yield* Effect.context<never>();

      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.runPromiseWith(context)(effect);

      const adjust = (duration: Duration.Input) =>
        run(TestClock.adjust(duration));

      yield* Effect.tryPromise(() =>
        body({
          adjust,
          load: async () => {
            const loaded = await harness(repo(), undefined, run);
            await settled(adjust);

            return loaded;
          },
        })
      );
    }).pipe(Effect.provide(TestClock.layer()))
  );

/**
 * Takes `key` from its holder for another activation, which keeps it until `handOver` is called and then gives it back:
 * whoever asks for the key meanwhile waits for that activation.
 */
const holdElsewhere = async (key: Parameters<ProcessClaims["yield"]>[0]) => {
  const handover = Promise.withResolvers<null>();

  await onClaims((claims) => claims.yield(key));
  await onClaims((claims) =>
    claims.claim(
      key,
      "elsewhere",
      ActivationIdSchema.make("elsewhere-epoch"),
      async () => {
        await handover.promise;
        await onClaims((held) => held.release(key, "elsewhere"));
      }
    )
  );

  return () => handover.resolve(null);
};

const assertShipRetired = async (
  h: Harness,
  event: Parameters<Harness["bus"]["emit"]>[0],
  adjust: (duration: Duration.Input) => Promise<void>
) => {
  const key = shipClaim(h.S("lead"));
  const holder = () => onClaims((claims) => claims.holderOf(key));

  await settled(adjust);
  assert.ok(await holder(), `${event.type}: a Ship writer holds the claim`);

  // The tap can return before the Pump releases its claim and announces the stop.
  const stop = Promise.withResolvers<true>();

  const unsubscribe = await onClaims((claims) =>
    claims.subscribe(key, () => stop.resolve(true))
  );

  try {
    const handled = h.bus.emit(event);
    assert.ok(
      (await secondsToSettle(handled, adjust, 3)) < 3,
      `${event.type}: the malformed event does not stall the tap`
    );
    await handled;

    const announced = (await secondsToSettle(stop.promise, adjust, 3)) < 3;
    assert.equal(
      await holder(),
      undefined,
      `${event.type}: the malformed event retires its Ship writer${announced ? "" : " (no stop bulletin)"}`
    );
    assert.ok(announced, `${event.type}: the Ship writer announces its stop`);
  } finally {
    unsubscribe();
  }
};

test("malformed host epochs stop the Ship writer and the tap still handles the next event: inbox delivery", () => {
  expectWarnings(
    /the review's share of a session\.inbox\.delivered event failed[\s\S]*Invalid date/u
  );

  return onTestClock(async ({ adjust, load }) => {
    const h = await load();
    const lead = h.S("lead");

    await h.createSession("lead", "build");
    await h.ship("");

    const waiting = shipOf(lead);
    assert.equal(waiting.status, "waiting");
    assert.ok(waiting.inbox);

    await assertShipRetired(
      h,
      {
        created: Number.NaN,
        data: { inboxID: waiting.inbox.id, sessionID: lead },
        type: "session.inbox.delivered",
      },
      adjust
    );
    assert.equal(shipOf(lead).status, "waiting");

    await settleOnClock(h.deliver(), adjust, "250 millis");
    assert.equal(
      shipOf(lead).status,
      "active",
      "the next valid inbox delivery activates the Ship"
    );
  });
});

test("malformed host epochs stop the Ship writer and the tap still handles the next event: execution failure", () => {
  expectWarnings(
    /the review's share of a session\.execution\.failed event failed[\s\S]*Invalid date/u
  );

  return onTestClock(async ({ adjust, load }) => {
    const h = await load();
    const lead = h.S("lead");

    await h.createSession("lead", "build");
    await h.ship("");
    await settleOnClock(h.deliver(), adjust, "250 millis");
    assert.equal(shipOf(lead).status, "active");

    await assertShipRetired(
      h,
      {
        created: Infinity,
        data: {
          error: { message: "not a valid execution event" },
          sessionID: lead,
        },
        type: "session.execution.failed",
      },
      adjust
    );
    assert.equal(shipOf(lead).status, "active");

    await settleOnClock(
      h.bus.emit({
        data: { error: { message: "the turn broke" }, sessionID: lead },
        type: "session.execution.failed",
      }),
      adjust,
      "250 millis"
    );
    assert.equal(
      shipOf(lead).status,
      "paused",
      "the next valid execution failure pauses the Ship"
    );
  });
});

test(
  "a host event whose ship cannot be brought up within the hook deadline fails the ship loop's share, and that ship reconciles from the host's record once it can: the event is not lost",
  { timeout: 30_000 },
  () => {
    expectWarnings(
      /the ship loop's share of a session\.execution\.failed event failed[\s\S]*ShipEventUnheard/u
    );

    return onTestClock(async ({ adjust, load }) => {
      const h = await load();
      const lead = h.S("lead");

      await h.createSession("lead", "build");
      await h.ship("");
      await h.deliver();
      assert.equal(shipOf(lead).status, "active");

      // Another activation holds the ship and hands it over only later: bringing it up here waits past the deadline.
      const handOver = await holdElsewhere(shipClaim(lead));

      h.projectOutcome("failed");

      const failing = h.bus.emit({
        data: { error: { message: "the turn broke" }, sessionID: lead },
        type: "session.execution.failed",
      });

      assert.equal(await settlesWithin(failing, 50), "pending");
      assert.equal(
        await secondsToSettle(failing, adjust, 60),
        10,
        "the tap moved on at the hook's 10-second deadline, not before or after"
      );
      assert.equal(shipOf(lead).status, "active", "not applied yet");

      // Once the ship can be brought up here, it reconciles from the host's record.
      handOver();
      await settled(adjust);

      assert.equal(
        shipOf(lead).status,
        "paused",
        "the ship reconciled from the host's record once it could be brought up: the event is not lost"
      );
    });
  }
);

const SEAL = SealIdSchema.make("directorate-20261128100000-7a95e5");
const CHILD = SessionIdSchema.make("ses_tap-child");

/** A child's execution ended, as the tap hears it and the review's share takes it. */
const childSucceeded =
  // SAFETY: the review's share of a child's ending reads only its type, creation time, and session.
  Object.assign(Object.create(null) as SessionEvent, {
    created: 0,
    data: { sessionID: CHILD },
    id: "evt-tap-child",
    type: "session.execution.succeeded",
  });

/**
 * Sessions over one review, `SEAL`, to which the child is bound: its door fails as `door` says, and the reviews marked
 * to reconcile are recorded.
 */
const sessionsOver = (door: Effect.Effect<never, MailroomError>) => {
  const reconciled: SealId[] = [];

  const sessions = Sessions.of({
    // SAFETY: the review's share of a child's ending reaches only the session's binding, its door, and reconcile.
    ...(Object.create(null) as Sessions["Service"]),
    active: () => Effect.undefined,
    boundTo: (session) => Effect.succeed(session === CHILD ? SEAL : undefined),
    mutate: () => door,
    // As the activation owns a posted write: it runs on a fiber no caller owns, and `then` hears how it ended first.
    post: (_seal, _writer, _transition, then) =>
      Effect.gen(function* posted() {
        const outcome = yield* Deferred.make<never, MailroomError>();

        yield* door.pipe(
          Effect.exit,
          Effect.flatMap((exit) =>
            then(exit).pipe(Effect.ensuring(Deferred.done(outcome, exit)))
          ),
          Effect.forkDetach
        );

        const afterHandled = Deferred.await(outcome);

        return { afterHandled, settled: afterHandled };
      }),
    reconcile: (seal) =>
      Effect.sync(() => {
        reconciled.push(seal);
      }),
  });

  return { reconciled, sessions };
};

/** The Location whose tap the shares of these tests run as. */
const TAPPED = "loc-tap-shares";

/** The events Location `location` owes again, taking them. */
const owedAt = (location: string) =>
  Effect.map(takeOwed(location), (entries) =>
    entries.map(({ event }) => event)
  );

/** Runs the review's share with `sessions`, as Location TAPPED's tap; the other services it names are not reached. */
const share = (sessions: Sessions["Service"]) =>
  applySessionEvent(childSucceeded).pipe(
    Effect.provideService(TappedAt, Option.some(TAPPED)),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(Sessions, sessions),
        // SAFETY: a child's ending reaches neither the host nor the records directly.
        Layer.succeed(Host, Object.create(null) as Plugin.Context),
        // SAFETY: as above, the records are never reached.
        Layer.succeed(Records, Object.create(null) as Records["Service"]),
        writerCapabilities
      )
    )
  );

const key = reviewClaim(SEAL);
const requestId = RequestIdSchema.make("tap-share");

const failures = [
  new ClaimContested({ holder: "elsewhere", key }),
  new MailroomClosed({ key }),
  new WriterStopped({ key }),
  new NotAdmitted({ key, requestId }),
  new AskTimedOut({ key, requestId }),
];

for (const failure of failures) {
  test(`a review write that fails with ${failure._tag} while the tap waits fails the review's share; the Station, not the write, marks exactly that review`, () =>
    runPromise(
      Effect.gen(function* failedShare() {
        const { reconciled, sessions } = sessionsOver(Effect.fail(failure));
        const exit = yield* Effect.exit(share(sessions));

        assert.ok(Exit.isFailure(exit), "the share failed");
        assert.match(String(exit.cause), /TapWriteFailed/u);
        assert.match(String(exit.cause), new RegExp(failure._tag, "u"));
        assert.deepEqual(reconciled, [], "the write marked nothing itself");
        assert.deepEqual(
          yield* owedAt(TAPPED),
          [childSucceeded],
          "its event is owed again to its Location's tap: the write never reached its review"
        );
        assert.equal(
          yield* useProcessClaims((claims) => claims.takeReconcile(key)).pipe(
            Effect.provide(writerCapabilities)
          ),
          true,
          "and its review is owed a reconciliation, should that tap never come back"
        );

        const touched = yield* sealsTouched(childSucceeded).pipe(
          Effect.provideService(Sessions, sessions)
        );

        assert.deepEqual(
          touched,
          [SEAL],
          "the Station marks exactly that review"
        );
      })
    ));
}

test("a review write interrupted before it was answered (its activation closed first) owes its event to its Location's tap, and its review a reconciliation", () =>
  runPromise(
    Effect.gen(function* interrupted() {
      const { reconciled, sessions } = sessionsOver(Effect.interrupt);
      const exit = yield* Effect.exit(share(sessions));

      assert.ok(
        Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
        "the share was interrupted with its write"
      );
      assert.deepEqual(reconciled, [], "nothing was marked through the review");
      assert.deepEqual(
        yield* owedAt(TAPPED),
        [childSucceeded],
        "its event is owed again to its Location's tap"
      );
      assert.equal(
        yield* useProcessClaims((claims) => claims.takeReconcile(key)).pipe(
          Effect.provide(writerCapabilities)
        ),
        true,
        "and its review is owed a reconciliation"
      );
    })
  ));

test("the process keeps 512 owed events: the 513th evicts the oldest, and the review whose event went is still owed a reconciliation", () =>
  runPromise(
    Effect.gen(function* evicted() {
      const others = "loc-tap-shares-others";

      const takeMark = useProcessClaims((claims) =>
        claims.takeReconcile(key)
      ).pipe(Effect.provide(writerCapabilities));

      yield* owedAt(TAPPED);
      yield* takeMark;

      const { sessions } = sessionsOver(Effect.interrupt);
      yield* Effect.exit(share(sessions));

      const newer = Array.from({ length: 512 }, (_, n) =>
        // SAFETY: the owed table keeps a host event as it is, reading nothing of it.
        Object.assign(Object.create(null) as SessionEvent, {
          id: `evt-tap-newer-${n}`,
          type: "session.idle",
        })
      );

      for (const event of newer) {
        yield* oweEvent(others, event);
      }

      assert.deepEqual(
        yield* owedAt(TAPPED),
        [],
        "the 513th owed event evicted the oldest"
      );
      assert.deepEqual(
        yield* owedAt(others),
        newer,
        "the 512 newer ones are all kept"
      );
      assert.equal(
        yield* takeMark,
        true,
        "the review whose event was evicted is still owed a reconciliation"
      );
    })
  ));

test("a review write still queued at the hook deadline is the activation's: the share is done, and if it fails later the write marks its review itself", () => {
  expectWarnings(
    /could not update ses_tap-child in directorate-20261128100000-7a95e5:[\s\S]*ClaimContested/u
  );

  return runPromise(
    Effect.gen(function* queued() {
      const { reconciled, sessions } = sessionsOver(
        Effect.sleep("15 seconds").pipe(
          Effect.andThen(
            Effect.fail(new ClaimContested({ holder: "elsewhere", key }))
          )
        )
      );

      const sharing = yield* Effect.forkChild(share(sessions));

      yield* TestClock.adjust("10 seconds");
      assert.ok(Option.isSome(Option.fromNullishOr(sharing.pollUnsafe())));
      yield* Fiber.join(sharing);
      assert.deepEqual(reconciled, [], "still on its way");

      yield* TestClock.adjust("5 seconds");
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));

      assert.deepEqual(reconciled, [SEAL], "the write marked its review");
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test(
  "end to end: a review the tap's write cannot reach fails the review's share, and the Station marks exactly that review; a healthy share marks nothing",
  { timeout: 20_000 },
  async () => {
    const h = await harness(repo());

    const sealed = await h.call("directorate_seal", {
      mode: "default",
      target: { kind: "auto" },
    });

    const id = sealOf(sealed.content);

    expectWarnings(
      /the review's share of a session\.idle event failed[\s\S]*TapWriteFailed[\s\S]*ClaimContested/u,
      new RegExp(
        `could not reconcile review ${id}:[\\s\\S]*ClaimContested`,
        "u"
      )
    );

    // Another activation holds the review and never hands it over.
    await onClaims((claims) =>
      claims.yield(reviewClaim(SealIdSchema.make(id)))
    );
    await onClaims((claims) =>
      claims.claim(
        reviewClaim(SealIdSchema.make(id)),
        "elsewhere",
        ActivationIdSchema.make("elsewhere-epoch"),
        () => Promise.reject(new Error("not handing it over"))
      )
    );

    await h.bus.emit({
      data: { sessionID: h.S("lead") },
      type: "session.idle",
    });
    await delay(50);

    // It lets go: the next event's share reaches the review, and nothing is marked.
    await onClaims((claims) =>
      claims.release(reviewClaim(SealIdSchema.make(id)), "elsewhere")
    );
    await h.bus.emit({
      data: { sessionID: h.S("lead") },
      type: "session.idle",
    });
  }
);

test("a review write the tap stopped waiting for that never reached its review owes its event: the tap applies it again before the next one", () => {
  expectWarnings(
    /could not update ses_tap-child in directorate-20261128100000-7a95e5:[\s\S]*MailroomClosed/u
  );

  return runPromise(
    Effect.gen(function* owed() {
      const location = `loc-owed-${SEAL}`;
      const host = yield* PubSub.unbounded<HostEvent>();
      let posts = 0;

      /** The review's door: the first write is cut off 15 seconds in (its activation closed first); the next commits. */
      const door = (): Effect.Effect<undefined, MailroomError> =>
        Effect.suspend(() => {
          posts += 1;

          return posts === 1
            ? Effect.sleep("15 seconds").pipe(
                Effect.andThen(Effect.fail(new MailroomClosed({ key })))
              )
            : Effect.undefined;
        });

      const sessions = Sessions.of({
        // SAFETY: the review's share of a child's ending reaches only the session's binding, its door, and reconcile.
        ...(Object.create(null) as Sessions["Service"]),
        active: () => Effect.undefined,
        boundTo: (session) =>
          Effect.succeed(session === CHILD ? SEAL : undefined),
        mutate: () => door(),
        post: (_seal, _writer, _transition, then) =>
          Effect.gen(function* posted() {
            const outcome = yield* Deferred.make<undefined, MailroomError>();

            yield* door().pipe(
              Effect.exit,
              Effect.flatMap((exit) =>
                then(exit).pipe(Effect.ensuring(Deferred.done(outcome, exit)))
              ),
              Effect.forkDetach
            );

            const afterHandled = Deferred.await(outcome);

            return { afterHandled, settled: afterHandled };
          }),
        reconcile: () => Effect.void,
      });

      const services = Layer.mergeAll(
        Layer.succeed(Sessions, sessions),
        // SAFETY: a child's ending reaches neither the host nor the records directly.
        Layer.succeed(Host, Object.create(null) as Plugin.Context),
        // SAFETY: as above, the records are never reached.
        Layer.succeed(Records, Object.create(null) as Records["Service"]),
        writerCapabilities
      );

      const scope = yield* Scope.make();

      const built = yield* Layer.buildWithScope(
        Station.layerAt(location).pipe(
          Layer.provideMerge(Mailroom.layer),
          Layer.provideMerge(writerCapabilities)
        ),
        scope
      );

      yield* Context.get(built, Station).start.pipe(
        Effect.provideService(
          StationDuties,
          stationDuties(
            Effect.succeed(Leased.make({ token: "granted" })),
            () => Effect.never,
            Effect.void,
            () => Effect.void,
            Stream.unwrap(
              Effect.map(PubSub.subscribe(host), Stream.fromSubscription)
            ),
            () => Effect.void,
            (event) =>
              isSessionEvent(event)
                ? applySessionEvent(event).pipe(Effect.provide(services))
                : Effect.void,
            Effect.succeedNone,
            () => Effect.void
          )
        ),
        Scope.provide(scope)
      );

      const flush = Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));

      yield* flush;
      yield* PubSub.publish(host, childSucceeded);
      yield* flush;
      yield* TestClock.adjust("10 seconds");
      yield* flush;
      assert.equal(posts, 1, "the tap moved on, its write still queued");

      yield* TestClock.adjust("5 seconds");
      yield* flush;

      // The next event, for a session no review owns: the owed one is applied first.
      yield* PubSub.publish(
        host,
        // SAFETY: as `childSucceeded`.
        Object.assign(Object.create(null) as HostEvent, {
          created: 0,
          data: { sessionID: SessionIdSchema.make("ses_tap-other") },
          id: "evt-tap-other",
          type: "session.execution.succeeded",
        })
      );
      yield* flush;

      assert.equal(posts, 2, "the owed event was applied again");
      assert.deepEqual(yield* owedAt(location), [], "and is owed no more");
      yield* useProcessClaims((claims) => claims.takeReconcile(key)).pipe(
        Effect.provide(writerCapabilities)
      );
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(TestClock.layer()))
  );
});
