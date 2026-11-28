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
import { Effect, Exit, Fiber, Layer, Option, Schema } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import {
  applySessionEvent,
  sealsTouched,
} from "../src/feature/dispatch/dispatch.ts";
import type { SessionEvent } from "../src/feature/dispatch/dispatch.ts";
import { Claims, reviewClaim, shipClaim } from "../src/platform/claims.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import {
  AskTimedOut,
  ClaimContested,
  MailroomClosed,
  NotAdmitted,
  RequestIdSchema,
  WriterStopped,
} from "../src/platform/mailroom.ts";
import { Host } from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import type { SealId } from "../src/seal/seal-id.ts";
import { Sessions } from "../src/seal/seal.ts";
import { ShipState } from "../src/workflow/ship/state.ts";
import { harness, present, repo, sealOf, settled, storage } from "./harness.ts";
import type { Harness } from "./harness.ts";
import { expectWarnings, runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const shipOf = (sessionID: string) =>
  Schema.decodeUnknownSync(ShipState)(
    present(storage.get(`ship:${sessionID}`))
  );

/** Runs `effect` on the process-wide Claims table, as another activation would. */
const onClaims = <A>(effect: (claims: Claims["Service"]) => Effect.Effect<A>) =>
  runPromise(Claims.use(effect).pipe(Effect.provide(Claims.layer)));

/** Whether `promise` settles within `millis` of real time. */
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
            const loaded = await harness(repo(), "tap-shares", run);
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
const holdElsewhere = async (
  key: Parameters<Claims["Service"]["yield"]>[0]
) => {
  const handover = Promise.withResolvers<null>();

  await onClaims((claims) => claims.yield(key));
  await onClaims((claims) =>
    claims.claim(key, "elsewhere", "elsewhere-epoch", async () => {
      await handover.promise;
      await onClaims((held) => held.release(key, "elsewhere"));
    })
  );

  return () => handover.resolve(null);
};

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

      await delay(20);
      assert.equal(await settlesWithin(failing, 50), "pending");
      await adjust(10_000);
      assert.equal(await settlesWithin(failing), "settled", "the tap moved on");
      assert.equal(shipOf(lead).status, "active", "not applied yet");

      // Once the ship can be brought up here, it reconciles from the host's record.
      handOver();
      await settled(adjust);

      assert.equal(shipOf(lead).status, "paused");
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
const sessionsOver = (door: Effect.Effect<never, unknown>) => {
  const reconciled: SealId[] = [];

  const sessions = Sessions.of({
    // SAFETY: the review's share of a child's ending reaches only the session's binding, its door, and reconcile.
    ...(Object.create(null) as Sessions["Service"]),
    active: () => Effect.undefined,
    boundTo: (session) => Effect.succeed(session === CHILD ? SEAL : undefined),
    mutate: () => door,
    reconcile: (seal) =>
      Effect.sync(() => {
        reconciled.push(seal);
      }),
  });

  return { reconciled, sessions };
};

/** Runs the review's share with `sessions`, on the test clock; the other services it names are not reached. */
const share = (sessions: Sessions["Service"]) =>
  applySessionEvent(childSucceeded).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(Sessions, sessions),
        // SAFETY: a child's ending reaches neither the host nor the records directly.
        Layer.succeed(Host, Object.create(null) as Plugin.Context),
        // SAFETY: as above, the records are never reached.
        Layer.succeed(Records, Object.create(null) as Records["Service"]),
        Claims.layer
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

test("a review write still queued at the hook deadline is durably on its way: the share is done, and if it fails later the write marks its review itself", () => {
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
        "elsewhere-epoch",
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
