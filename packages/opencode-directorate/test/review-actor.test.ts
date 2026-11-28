// The live Review actor through its bureau: the budget clock files an overdue review once; a recovery-wake write runs to
// its end when the actor's scope closes under it and the next activation reads what it wrote; a cancelled write commits
// nothing and the next command runs; filing frees the review's frozen values; and no event is a dead letter.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { Plugin } from "@opencode/plugin/effect";
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Ref,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";

import { platformLayer } from "../src/index.ts";
import { Host, Mailroom } from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import { Seal } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import type { SealId } from "../src/seal/seal-id.ts";
import { BackgroundWrite, RecoveryWake, Sessions } from "../src/seal/seal.ts";
import { bureauLayer, ReviewBureau } from "../src/workflow/review/review.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const stateDir = mkdtempSync(path.join(tmpdir(), "directorate-review-actor-"));

after(() => rmSync(stateDir, { force: true, recursive: true }));

/** The host as far as the bureau reaches it here: session records, instruction entries, interrupts, and notices. */
const makeHost = () =>
  // SAFETY: the bureau touches only the session domain below in these tests.
  Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: "/review-actor" },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          agent: "directorate_liaison",
          id: sessionID,
          location: { directory: "/review-actor" },
          time: {},
        }),
      instructions: {
        entry: {
          list: () => Effect.succeed([]),
          put: () => Effect.void,
          remove: () => Effect.void,
        },
      },
      interrupt: () => Effect.void,
      synthetic: () => Effect.void,
    },
  });

/** The bureau over a fake host and this file's own temporary state directory, never the user's. */
const bureauOver = () =>
  bureauLayer.pipe(
    Layer.provideMerge(Layer.succeed(Host, makeHost())),
    Layer.provideMerge(platformLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
      )
    )
  );

type Services = Layer.Success<ReturnType<typeof bureauOver>>;

const T0 = DateTime.makeUnsafe("2026-04-04T09:00:00.000Z");

let unique = 0;

/** An open review stored under the state directory, whose budget runs `minutes` from T0. */
const storeSeal = (minutes: number) =>
  Effect.gen(function* stored() {
    const store = yield* Records;
    assert.ok(
      store.root.startsWith(stateDir),
      "the test writes only its own state directory"
    );

    const id = SealIdSchema.make(
      `directorate-20260404090000-${(unique += 1).toString(16).padStart(6, "0")}`
    );

    const seal = bareSeal({
      budgetMinutes: minutes,
      createdAt: T0,
      deadline: DateTime.add(T0, { minutes }),
      id,
    });

    yield* store.create(id, store.saveBoth(seal, emptyLedger));

    return seal;
  });

/** A write that changes the seal's description. */
const describe = (sealId: SealId, description: string) =>
  Sessions.use((sessions) =>
    sessions.mutate(sealId, BackgroundWrite.make({}), (review) =>
      Effect.succeed({
        out: undefined,
        seal: Seal.make({ ...review.seal, description }),
      })
    )
  );

/** Files the review through `sessions`' door: its report and reported seal. */
const fileWith = (sessions: typeof Sessions.Service, sealId: SealId) =>
  sessions.mutate(sealId, BackgroundWrite.make({}), (review) =>
    Effect.gen(function* filed() {
      return {
        out: undefined,
        report: "# Directive",
        seal: Seal.make({ ...review.seal, reportedAt: yield* DateTime.now }),
      };
    })
  );

/** Files the review: its report and reported seal, through the door. */
const file = (sealId: SealId) =>
  Sessions.use((sessions) => fileWith(sessions, sealId));

/** Waits, in real time, until `check` holds (file writes run on the real clock). */
const eventually = (check: Effect.Effect<boolean>) =>
  Effect.gen(function* poll() {
    for (let tries = 0; tries < 200; tries += 1) {
      if (yield* check) {
        return true;
      }

      yield* Effect.promise(() => delay(5));
    }

    return false;
  });

const run = <A, E>(body: Effect.Effect<A, E, Services | Scope.Scope>) =>
  runPromise(body.pipe(Effect.provide(bureauOver()), Effect.scoped));

const noDeadLetters = Effect.gen(function* noDeadLetters() {
  assert.equal(yield* (yield* Mailroom).deadLetters, 0, "no dead letters");
});

test("the budget clock files an overdue review once, past the deadline and its grace period", () =>
  run(
    Effect.gen(function* overdue() {
      yield* TestClock.setTime(DateTime.toEpochMillis(T0));
      const bureau = yield* ReviewBureau;
      const store = yield* Records;
      const sessions = yield* Sessions;
      const filings = yield* Ref.make(0);
      const seal = yield* storeSeal(10);

      yield* bureau.arm(DateTime.toEpochMillis(T0), (id) =>
        Ref.update(filings, (n) => n + 1).pipe(
          Effect.andThen(fileWith(sessions, id))
        )
      );
      yield* bureau.adopt(seal.id);

      // Locked at minute 10, still inside the two-minute grace period at minute 11.
      yield* TestClock.adjust("11 minutes");
      yield* Effect.promise(() => delay(20));
      assert.equal(yield* Ref.get(filings), 0);

      yield* TestClock.adjust("1 minute");

      const reported = yield* eventually(
        store.load(seal.id).pipe(
          Effect.map((s) => s.reportedAt !== undefined),
          Effect.orElseSucceed(() => false)
        )
      );

      assert.ok(reported, "filed at the deadline plus grace");
      assert.equal(yield* Ref.get(filings), 1);

      yield* TestClock.adjust("30 minutes");
      yield* Effect.promise(() => delay(20));
      assert.equal(yield* Ref.get(filings), 1, "filed once");
      yield* noDeadLetters;
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("a recovery-wake write runs to its end when the actor's scope closes under it; the next activation reads it", () =>
  runPromise(
    Effect.gen(function* wake() {
      const scope = yield* Scope.make();
      const services = yield* Layer.buildWithScope(bureauOver(), scope);
      const seal = yield* storeSeal(60).pipe(Effect.provide(services));
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      const writing = yield* Sessions.use((sessions) =>
        sessions.mutate(seal.id, RecoveryWake.make({}), (review) =>
          Effect.gen(function* intendThenWake() {
            yield* review.checkpoint(
              Seal.make({ ...review.seal, description: "intent" })
            );
            yield* Deferred.succeed(entered, true);
            yield* Deferred.await(release);

            return {
              out: undefined,
              seal: Seal.make({ ...review.seal, description: "woken" }),
            };
          })
        )
      ).pipe(Effect.provide(services), Effect.forkChild);

      yield* Deferred.await(entered);
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
      yield* Effect.promise(() => delay(20));
      yield* Deferred.succeed(release, true);
      yield* Fiber.join(closing);
      yield* Fiber.await(writing);

      // The next activation reads what the wake committed, intent and outcome alike.
      const next = yield* Records.use((store) => store.load(seal.id)).pipe(
        Effect.provide(bureauOver())
      );

      assert.equal(next.description, "woken");
    }).pipe(Effect.scoped)
  ));

test("a write cancelled before its commit commits nothing, and the review's next command runs", () =>
  run(
    Effect.gen(function* cancelled() {
      const store = yield* Records;
      const sessions = yield* Sessions;
      const seal = yield* storeSeal(60);
      const entered = yield* Deferred.make<true>();

      const slow = yield* sessions
        .mutate(seal.id, BackgroundWrite.make({}), (review) =>
          Deferred.succeed(entered, true).pipe(
            Effect.andThen(Effect.never),
            Effect.as({
              out: undefined,
              seal: Seal.make({ ...review.seal, description: "never" }),
            })
          )
        )
        .pipe(Effect.forkChild);

      yield* Deferred.await(entered);
      yield* Fiber.interrupt(slow);
      yield* describe(seal.id, "next");

      assert.equal((yield* store.load(seal.id)).description, "next");
      yield* noDeadLetters;
    })
  ));

test("filing a review frees the values frozen for it while it was open", () =>
  run(
    Effect.gen(function* frozen() {
      const sessions = yield* Sessions;
      const seal = yield* storeSeal(60);
      const line = yield* sessions.memo<string>();

      assert.equal(yield* line(seal.id, Effect.succeed("open")), "open");
      assert.equal(yield* line(seal.id, Effect.succeed("again")), "open");
      yield* file(seal.id);
      assert.equal(
        yield* line(seal.id, Effect.succeed("after")),
        "after",
        "freed when the review filed"
      );
      yield* noDeadLetters;
    })
  ));

test("a gap marked on a review without runs to settle leaves it serving the door", () =>
  run(
    Effect.gen(function* gap() {
      const bureau = yield* ReviewBureau;
      const store = yield* Records;
      const seal = yield* storeSeal(60);

      yield* bureau.adopt(seal.id);
      yield* bureau.reconcile(seal.id);
      yield* describe(seal.id, "after the gap");

      assert.equal((yield* store.load(seal.id)).description, "after the gap");
      yield* noDeadLetters;
    })
  ));
