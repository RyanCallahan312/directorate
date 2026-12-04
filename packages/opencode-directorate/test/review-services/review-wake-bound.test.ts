import { afterAll, afterEach, test } from "bun:test";
// A recovery wake runs uninterruptibly, so every host call in it is bounded: a host that never answers a read during
// the wake cannot keep the review's writer alive past its activation's close.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Plugin } from "@opencode/plugin/effect";
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Ref,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";

import { platformLayer } from "../../src/composition.ts";
import {
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import { Host } from "../../src/platform/platform.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { Records } from "../../src/records/records.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { ReviewReconciliation } from "../../src/seal/seal.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { Recovery } from "../../src/workflow/review/custody.ts";
import { ReviewLoadTime } from "../../src/workflow/review/effect/arming.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { wallSleep } from "../wall-sleep.ts";

afterEach(verifyLogs);

const stateDir = mkdtempSync(path.join(tmpdir(), "directorate-wake-bound-"));

afterAll(() => rmSync(stateDir, { force: true, recursive: true }));

const LEAD = SessionIdSchema.make("ses_wake-lead");
const T0 = DateTime.makeUnsafe("2026-06-06T09:00:00.000Z");
const ID = SealIdSchema.make("directorate-20260606090000-0a0a0a");

/**
 * A host whose Liaison session is stalled (its turn was orphaned) and records the review, and whose message history
 * never answers once `asked` is done: the wake reads it after its own checks.
 */
const stalledHost = (asked: Deferred.Deferred<true>) =>
  // SAFETY: the review's watch, probe, and wake touch only the session domain below.
  Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: stateDir },
    session: {
      context: () =>
        Deferred.succeed(asked, true).pipe(Effect.andThen(Effect.never)),
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          agent: "directorate_liaison",
          id: sessionID,
          location: { directory: stateDir },
          time: { busy: DateTime.toEpochMillis(T0) },
        }),
      instructions: {
        entry: {
          list: () =>
            Effect.succeed([
              { key: "directorate-seal", value: `Active seal ${ID}` },
            ]),
          put: () => Effect.void,
          remove: () => Effect.void,
        },
      },
      interrupt: () => Effect.void,
      synthetic: () => Effect.void,
      wait: () => Effect.void,
    },
  });

/** `effect`, failing the test after two seconds of real time instead of hanging. */
/**
 * `effect`, which must finish without the test clock moving: a real-time bound (5 s) only for failing, never a wait a
 * passing run depends on. Past it the test fails on an assertion naming `what`.
 */
const within = <A, E>(effect: Effect.Effect<A, E>, what: string) =>
  Effect.raceFirst(
    effect.pipe(Effect.asSome),
    wallSleep(5000).pipe(Effect.as(Option.none<A>()))
  ).pipe(
    Effect.map((done) => {
      assert.ok(Option.isSome(done), what);

      return done.value;
    })
  );

const activation = (asked: Deferred.Deferred<true>) =>
  reviewLayer.pipe(
    Layer.provideMerge(Layer.succeed(Host, stalledHost(asked))),
    Layer.provideMerge(platformLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
      )
    )
  );

test("a host read that never answers during a recovery wake does not keep the writer alive past its activation's close", () =>
  runPromise(
    Effect.gen(function* bounded() {
      yield* TestClock.setTime(DateTime.toEpochMillis(T0));
      const asked = yield* Deferred.make<true>();
      const scope = yield* Scope.make();
      const services = yield* Layer.buildWithScope(activation(asked), scope);
      const store = yield* Records.pipe(Effect.provide(services));

      // Sealed before this activation loaded, by a Liaison whose turn a restart orphaned: it may be woken.
      yield* store.create(
        ID,
        store.saveBoth(
          bareSeal({
            budgetMinutes: 60,
            createdAt: T0,
            deadline: DateTime.add(T0, { minutes: 60 }),
            host: stateDir,
            id: ID,
            ownerSession: LEAD,
          }),
          emptyLedger
        )
      );

      yield* TestClock.adjust("1 minute");

      const loadedAt = EpochMillis.make(
        DateTime.toEpochMillis(DateTime.add(T0, { minutes: 1 }))
      );

      yield* Effect.gen(function* startReview() {
        const arming = yield* ReviewLoadTime;
        const recovery = yield* ReviewReconciliation;
        yield* arming.arm(loadedAt);
        yield* recovery.hydrateReview(ID);
      }).pipe(Effect.provide(services));

      // The review's watch finds the stalled Liaison and starts the wake, which reads the session's history.
      yield* TestClock.adjust("30 seconds");
      yield* within(Deferred.await(asked), "the wake reading the history");

      const closed = yield* Ref.make(false);

      const closing = yield* Scope.close(scope, Exit.void).pipe(
        Effect.andThen(Ref.set(closed, true)),
        // Detached: a close that never ends must fail this test, not hang it.
        Effect.forkDetach
      );

      // The wake waits for the read inside its uninterruptible region: at 9 seconds the activation cannot close yet.
      yield* TestClock.adjust("9 seconds");
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 200 }));
      assert.equal(
        yield* Ref.get(closed),
        false,
        "at 9 seconds the wake still waits for the history"
      );

      // At 10 seconds it gives the read up, the writer stops, and the activation closes, well inside the 30-second cap.
      yield* TestClock.adjust("1 second");
      yield* within(
        Fiber.join(closing),
        "the activation closed once the wake gave its read up at 10 seconds"
      );
      assert.ok(yield* Ref.get(closed), "the activation closed");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("recovery compares the recorded admission time inclusively and never treats its absence as a finite time", () => {
  const pending = Recovery.make({
    id: MessageIdSchema.make("msg_recovery"),
    ownerSession: LEAD,
  });

  const admitted = pending.admittedAs(T0);
  const time = DateTime.toEpochMillis(T0);

  assert.equal(
    pending.admittedAtOrAfter(EpochMillis.make(-Number.MAX_VALUE)),
    false
  );
  assert.equal(admitted.admittedAtOrAfter(EpochMillis.make(time - 1)), true);
  assert.equal(
    admitted.admittedAtOrAfter(EpochMillis.make(time)),
    true,
    "the recorded millisecond itself counts"
  );
  assert.equal(admitted.admittedAtOrAfter(EpochMillis.make(time + 1)), false);
});
