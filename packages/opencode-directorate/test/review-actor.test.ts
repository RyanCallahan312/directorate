// The live Review actor through its bureau: the budget clock files an overdue review once; a recovery-wake write runs to
// its end when the actor's scope closes under it and the next activation reads what it wrote; a cancelled write commits
// nothing and the next command runs; a new review is captured in its actor (a failed or cancelled capture leaves
// nothing, a written journal stays); and no event is a dead letter.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { Plugin } from "@opencode/plugin/effect";
import {
  createEffectActor,
  createEffectLogic,
  sendAndAwait,
} from "@xstate/effect";
import {
  Clock,
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { types } from "xstate";
import type { AnyActorLogic, InputFrom, OutputFrom } from "xstate";

import { Dispatch } from "../src/feature/dispatch/lifecycle.ts";
import { LedgerJson } from "../src/feature/ledger/entry.ts";
import { platformLayer } from "../src/index.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { MailroomTelemetry } from "../src/platform/mailroom.ts";
import { Host } from "../src/platform/platform.ts";
import { RequestIdSchema } from "../src/platform/reply-channel.ts";
import { EpochMillis } from "../src/platform/stored.ts";
import type {
  RecordDamaged,
  SealNotFound,
} from "../src/records/record-errors.ts";
import {
  RecordDiscovery,
  Records,
  ReportPublication,
  StoreVersion,
} from "../src/records/records.ts";
import { Seal, SealJson } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import type { SealId } from "../src/seal/seal-id.ts";
import { BackgroundWrite, RecoveryWake, ReviewDoor } from "../src/seal/seal.ts";
import { reviewMachine } from "../src/workflow/review/actor.ts";
import {
  captureLogic,
  epilogueLogic,
  fileLogic,
  freshLogic,
  probeLogic,
  reconcileLogic,
  refreshLogic,
  restoreLogic,
  settingsLogic,
  transactLogic,
  wakeLogic,
} from "../src/workflow/review/logic.ts";
import {
  activeStatePaths,
  announced,
  awaitReviewStopped,
  hasLaunchesOf,
  liveReviewLaunches,
  sameAnnouncement,
  tookOriginFrom,
  writerReaders,
} from "../src/workflow/review/machine/selectors.ts";
import {
  armedBureauLayer,
  bureauLayer,
  ReviewBureau,
} from "../src/workflow/review/review.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { expectWarnings, runPromise, verifyLogs } from "./logs.ts";
import { processClaims } from "./process-claims.ts";
import type { ProcessClaims } from "./process-claims.ts";

afterEach(verifyLogs);

const stateDir = mkdtempSync(path.join(tmpdir(), "directorate-review-actor-"));

after(() => rmSync(stateDir, { force: true, recursive: true }));

/** The host as far as the bureau reaches it here: session records, instruction entries, interrupts, and notices. */
const makeHost = (interrupted: string[] = [], directory = "/review-actor") =>
  // SAFETY: the bureau touches only the session domain below in these tests.
  Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory },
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
      interrupt: ({ sessionID }: { sessionID: string }) =>
        Effect.sync(() => {
          interrupted.push(sessionID);
        }),
      synthetic: () => Effect.void,
    },
  });

/** The bureau over a fake host and this file's own temporary state directory, never the user's. */
const bureauOver = (
  interrupted: string[] = [],
  directory?: string,
  layer = bureauLayer
) =>
  layer.pipe(
    Layer.provideMerge(Layer.succeed(Host, makeHost(interrupted, directory))),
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

/** A new review's id, under this file's state directory. */
const freshId = () =>
  SealIdSchema.make(
    `directorate-20260404090000-${(unique += 1).toString(16).padStart(6, "0")}`
  );

/** A write that changes the seal's description. */
const describe = (sealId: SealId, description: string) =>
  ReviewDoor.use((door) =>
    door.mutate(sealId, BackgroundWrite.make({}), (review) =>
      Effect.succeed({
        out: undefined,
        seal: Seal.make({ ...review.seal, description }),
      })
    )
  );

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
  assert.equal(
    yield* (yield* MailroomTelemetry).deadLetters,
    0,
    "no dead letters"
  );
});

/** Whether `store` holds the seal reported. */
const isReported = (store: typeof Records.Service, sealId: SealId) =>
  store.load(sealId).pipe(
    Effect.map((s) => s.reportedAt !== undefined),
    Effect.orElseSucceed(() => false)
  );

test("the budget clock files an overdue review once, past the deadline and its grace period, in its `filing` state", () =>
  run(
    Effect.gen(function* overdue() {
      yield* TestClock.setTime(DateTime.toEpochMillis(T0));
      const bureau = yield* ReviewBureau;
      const store = yield* Records;
      const seal = yield* storeSeal(10);
      const states: string[] = [];

      yield* bureau.arm(EpochMillis.make(DateTime.toEpochMillis(T0)));
      yield* bureau.adopt(seal.id);

      const watched = yield* Stream.runForEach(bureau.states(seal.id), (now) =>
        Effect.sync(() => states.push(...now))
      ).pipe(Effect.forkScoped);

      // Locked at minute 10, still inside the two-minute grace period at minute 11.
      yield* TestClock.adjust("11 minutes");
      yield* Effect.promise(() => delay(20));
      assert.equal(yield* isReported(store, seal.id), false);

      yield* TestClock.adjust("1 minute");

      assert.ok(
        yield* eventually(isReported(store, seal.id)),
        "filed at the deadline plus grace"
      );
      assert.ok(
        states.includes("open.work.filing"),
        "the deadline filing ran in the review's own `filing` state"
      );

      const filed = yield* store.load(seal.id);

      yield* TestClock.adjust("30 minutes");
      yield* Effect.promise(() => delay(20));
      assert.deepEqual(
        (yield* store.load(seal.id)).reportedAt,
        filed.reportedAt,
        "filed once"
      );
      yield* Fiber.interrupt(watched);
      yield* noDeadLetters;
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("the activation's bureau is armed as it is built: a review it brings up does its unattended work with no arm call", () =>
  runPromise(
    Effect.gen(function* armedOnBuild() {
      const bureau = yield* ReviewBureau;
      const store = yield* Records;

      assert.equal(yield* bureau.armed, true, "armed before anything ran");

      yield* TestClock.setTime(DateTime.toEpochMillis(T0));
      const seal = yield* storeSeal(10);
      yield* bureau.adopt(seal.id);
      yield* TestClock.adjust("12 minutes");

      assert.ok(
        yield* eventually(isReported(store, seal.id)),
        "the deadline filing ran"
      );
      yield* noDeadLetters;
    }).pipe(
      // Built on the test clock at its start, long before the review was sealed: none of its reviews may be woken.
      Effect.provide(
        bureauOver([], undefined, armedBureauLayer).pipe(
          Layer.provideMerge(TestClock.layer())
        )
      ),
      Effect.scoped
    )
  ));

test("a deadline filing that fails once is filed again on the review's next watch tick", () => {
  expectWarnings(/could not save the deadline report/u);

  return run(
    Effect.gen(function* retried() {
      yield* TestClock.setTime(DateTime.toEpochMillis(T0));
      const bureau = yield* ReviewBureau;
      const store = yield* Records;
      const seal = yield* storeSeal(10);
      const dir = path.join(store.root, seal.id);
      const states: (readonly string[])[] = [];

      yield* bureau.arm(EpochMillis.make(DateTime.toEpochMillis(T0)));
      // Brought up 10 seconds in, so its 30-second watch never ticks in the instant the deadline's grace ends.
      yield* TestClock.adjust("10 seconds");
      yield* bureau.adopt(seal.id);
      yield* Stream.runForEach(bureau.states(seal.id), (now) =>
        Effect.sync(() => states.push(now))
      ).pipe(Effect.forkScoped);
      // The permission bits, to restore them as they were.
      const mode = statSync(dir).mode % 0o1000;
      // A seal directory that cannot be written fails the filing's commit, which leaves the review open.
      chmodSync(dir, 0o500);

      // Past the deadline and its grace period: the first filing fails, and the review is back at idle. The clock moves
      // in 10-second steps, each settled before the next, so every watch tick reads the time it fired at: a tick that
      // read a later time would find the grace over before the window's own timer did, and re-classify the window into
      // `overdue` a second time, owing the filing again whether or not `overdue` re-arms.
      for (let step = 0; step < 72; step += 1) {
        yield* TestClock.adjust("10 seconds");
        yield* Effect.promise(() => delay(2));
      }

      assert.ok(
        yield* eventually(
          Effect.sync(
            () =>
              states.some((now) => now.includes("open.work.filing")) &&
              (states.at(-1)?.includes("open.work.idle") ?? false)
          )
        ),
        "the first filing ran and ended"
      );
      assert.equal(yield* isReported(store, seal.id), false, "left open");

      // The filing is still owed: once the directory can be written, the review's next watch tick files it.
      chmodSync(dir, mode);
      yield* TestClock.adjust("30 seconds");

      assert.ok(
        yield* eventually(isReported(store, seal.id)),
        "filed on the next tick"
      );
      yield* noDeadLetters;
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

/** Ages the seal's directory and every file in it `days` days into the past. */
const age = (dir: string, days: number) => {
  const then = new Date(Date.now() - days * 86_400_000);

  for (const name of readdirSync(dir)) {
    utimesSync(path.join(dir, name), then, then);
  }

  utimesSync(dir, then, then);
};

test("retention keeps an aged review whose actor runs, here or in another activation, and removes an unclaimed one", () =>
  runPromise(
    Effect.gen(function* retention() {
      // Two activations of one process: each builds its own bureau over the shared Claims table.
      const here = yield* Layer.build(bureauOver());
      const there = yield* Layer.build(bureauOver());
      const store = yield* Records.pipe(Effect.provide(here));
      const live = yield* storeSeal(60).pipe(Effect.provide(here));
      const elsewhere = yield* storeSeal(60).pipe(Effect.provide(here));
      const unclaimed = yield* storeSeal(60).pipe(Effect.provide(here));

      // Each live review's actor comes up with no command and no bound session.
      yield* ReviewBureau.use((b) => b.adopt(live.id)).pipe(
        Effect.provide(here)
      );
      yield* ReviewBureau.use((b) => b.adopt(elsewhere.id)).pipe(
        Effect.provide(there)
      );

      for (const seal of [live, elsewhere, unclaimed]) {
        age(path.join(store.root, seal.id), 32);
      }

      yield* RecordDiscovery.use((discovery) => discovery.gc()).pipe(
        Effect.provide(here)
      );

      assert.ok(existsSync(path.join(store.root, live.id)), "held here");
      assert.ok(
        existsSync(path.join(store.root, elsewhere.id)),
        "held by another activation"
      );
      assert.equal(
        existsSync(path.join(store.root, unclaimed.id)),
        false,
        "no live writer: removed"
      );
    }).pipe(Effect.scoped)
  ));

test("boot finishes a filing whose epilogue a stop cut short: its running children stop, and the note it is owed goes", () => {
  const interrupted: string[] = [];
  const child = SessionIdSchema.make("ses_epilogue-child");

  return runPromise(
    Effect.gen(function* owed() {
      const store = yield* Records;
      const bureau = yield* ReviewBureau;
      const id = freshId();

      const open = bareSeal({
        budgetMinutes: 60,
        children: [
          new Dispatch({
            agent: "directorate_auditor",
            call: CallIdSchema.make("call-epilogue"),
            prompt: "question: q",
            session: child,
            startedAt: T0,
            status: "running",
          }),
        ],
        createdAt: T0,
        deadline: DateTime.add(T0, { minutes: 60 }),
        // Sealed where this activation runs (a directory outside any repository).
        host: stateDir,
        id,
        ownerSession: SessionIdSchema.make("ses_epilogue-lead"),
      });

      // As a stop right after the filing was published leaves it: reported, its epilogue not run.
      yield* store.create(id, store.saveBoth(open, emptyLedger));
      yield* (yield* ReportPublication).publish(
        Seal.make({ ...open, reportedAt: DateTime.add(T0, { minutes: 5 }) }),
        "# Directive"
      );

      yield* bureau.boot;

      assert.ok(
        yield* eventually(
          Effect.sync(
            () =>
              interrupted.includes(child) &&
              !existsSync(path.join(store.root, id, "epilogue.owed"))
          )
        ),
        "the epilogue ran: the child stopped, and the note went"
      );
      yield* noDeadLetters;
    }).pipe(Effect.provide(bureauOver(interrupted, stateDir)), Effect.scoped)
  );
});

test("a recovery-wake write runs to its end when the actor's scope closes under it; the next activation reads it", () =>
  runPromise(
    Effect.gen(function* wake() {
      const scope = yield* Scope.make();
      const services = yield* Layer.buildWithScope(bureauOver(), scope);
      const seal = yield* storeSeal(60).pipe(Effect.provide(services));
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      const writing = yield* ReviewDoor.use((door) =>
        door.mutate(seal.id, RecoveryWake.make({}), (review) =>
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
      const door = yield* ReviewDoor;
      const seal = yield* storeSeal(60);
      const entered = yield* Deferred.make<true>();

      const slow = yield* door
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

/** A new review's first seal: open, its budget running `minutes` from T0. */
const firstSeal = (id: SealId, minutes = 60) =>
  bareSeal({
    budgetMinutes: minutes,
    createdAt: T0,
    deadline: DateTime.add(T0, { minutes }),
    id,
  });

/** Whether this activation's Claims list the review as held: its actor runs. */
const heldBy = (claims: ProcessClaims) => (id: SealId) =>
  claims.claimedSeals.pipe(Effect.map((seals) => seals.has(id)));

test("a new review is captured and committed in its own actor, which then serves it open", () =>
  run(
    Effect.gen(function* captured() {
      const bureau = yield* ReviewBureau;
      const store = yield* Records;
      const id = freshId();

      const out = yield* bureau.capture(
        id,
        Effect.succeed({
          ledger: emptyLedger,
          out: "sealed",
          seal: firstSeal(id),
        })
      );

      assert.equal(out, "sealed");
      assert.equal((yield* store.load(id)).id, id);
      assert.ok(
        yield* heldBy(yield* processClaims)(id),
        "the review's actor runs on"
      );

      yield* describe(id, "next");
      assert.equal((yield* store.load(id)).description, "next");
      yield* noDeadLetters;
    })
  ));

test("a capture that fails before its commit leaves no directory, and its actor ends", () =>
  run(
    Effect.gen(function* failed() {
      const bureau = yield* ReviewBureau;
      const store = yield* Records;
      const id = freshId();
      const dir = path.join(store.root, id);
      const held = heldBy(yield* processClaims);

      const failure = yield* bureau
        .capture(
          id,
          Effect.sync(() => {
            // A capture writes into the new seal's directory before it fails.
            writeFileSync(path.join(dir, "diff.patch"), "partial\n");
          }).pipe(Effect.andThen(Effect.fail("files kept changing")))
        )
        .pipe(Effect.flip);

      assert.equal(failure, "files kept changing");
      assert.equal(existsSync(dir), false, "the uncommitted directory goes");
      assert.ok(
        yield* eventually(held(id).pipe(Effect.map((h) => !h))),
        "the discarded review's actor ended"
      );
      yield* noDeadLetters;
    })
  ));

test("a capture that fails after its pair commit's journal was written keeps that commit", () =>
  run(
    Effect.gen(function* journaled() {
      const bureau = yield* ReviewBureau;
      const store = yield* Records;
      const id = freshId();

      const pair = JSON.stringify({
        ledger: yield* Schema.encodeEffect(LedgerJson)(emptyLedger),
        seal: yield* Schema.encodeEffect(SealJson)(firstSeal(id)),
      });

      yield* bureau
        .capture(
          id,
          Effect.sync(() => {
            // The pair's commit point, alone: commit.json holds both files' texts.
            writeFileSync(path.join(store.root, id, "commit.json"), pair);
          }).pipe(Effect.andThen(Effect.fail("stopped after the journal")))
        )
        .pipe(Effect.flip);

      assert.equal((yield* store.load(id)).id, id, "the journal is the seal");
      yield* noDeadLetters;
    })
  ));

test("cancelling a capture stops it before its commit: nothing is left, and its actor ends", () =>
  run(
    Effect.gen(function* cancelled() {
      const bureau = yield* ReviewBureau;
      const store = yield* Records;
      const id = freshId();
      const started = yield* Deferred.make<true>();
      const held = heldBy(yield* processClaims);

      const capturing = yield* bureau
        .capture(
          id,
          Deferred.succeed(started, true).pipe(
            Effect.andThen(Effect.never),
            Effect.as({
              ledger: emptyLedger,
              out: "never",
              seal: firstSeal(id),
            })
          )
        )
        .pipe(Effect.forkChild);

      yield* Deferred.await(started);
      yield* Fiber.interrupt(capturing);

      assert.ok(
        yield* eventually(
          held(id).pipe(
            Effect.map((h) => !h && !existsSync(path.join(store.root, id)))
          )
        ),
        "the cancelled capture left no directory and no actor"
      );
      yield* noDeadLetters;
    })
  ));

test("a capture stopped by its activation closing commits nothing, and its caller hears the writer stopped", () =>
  runPromise(
    Effect.gen(function* closed() {
      const scope = yield* Scope.make();
      const services = yield* Layer.buildWithScope(bureauOver(), scope);
      const { root } = yield* Records.pipe(Effect.provide(services));
      const id = freshId();
      const started = yield* Deferred.make<true>();

      const capturing = yield* ReviewBureau.use((bureau) =>
        bureau.capture(
          id,
          Deferred.succeed(started, true).pipe(
            Effect.andThen(Effect.never),
            Effect.as({
              ledger: emptyLedger,
              out: "never",
              seal: firstSeal(id),
            })
          )
        )
      ).pipe(Effect.provide(services), Effect.forkChild);

      yield* Deferred.await(started);
      yield* Scope.close(scope, Exit.void);

      const failure = yield* Fiber.join(capturing).pipe(Effect.flip);

      assert.equal(failure._tag, "WriterStopped");
      assert.equal(existsSync(path.join(root, id)), false);
    }).pipe(Effect.scoped)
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

test("a wall clock that passed a budget boundary while the machine slept re-arms the review's window from now", () => {
  let skew = 0;

  return runPromise(
    Effect.gen(function* slept() {
      yield* TestClock.setTime(DateTime.toEpochMillis(T0));
      const base = yield* Clock.Clock;

      // Sleeps run on the test clock; the wall clock reads `skew` ahead of it, as after the machine slept.
      const wall: Clock.Clock = {
        currentTimeMillis: Effect.sync(
          () => base.currentTimeMillisUnsafe() + skew
        ),
        currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + skew,
        currentTimeNanos: Effect.sync(
          () => base.currentTimeNanosUnsafe() + BigInt(skew) * 1_000_000n
        ),
        currentTimeNanosUnsafe: () =>
          base.currentTimeNanosUnsafe() + BigInt(skew) * 1_000_000n,
        monotonicTimeNanos: base.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
        sleep: (duration) => base.sleep(duration),
      };

      yield* Effect.gen(function* review() {
        const bureau = yield* ReviewBureau;
        const seal = yield* storeSeal(60);
        const states: (readonly string[])[] = [];

        yield* bureau.adopt(seal.id);
        yield* Stream.runForEach(bureau.states(seal.id), (now) =>
          Effect.sync(() => states.push(now))
        ).pipe(Effect.forkScoped);

        assert.ok(
          yield* eventually(
            Effect.sync(
              () => states.at(-1)?.includes("open.window.normal") ?? false
            )
          )
        );

        // The machine slept 61 minutes: the deadline passed, but no timer fired. The next watch tick notices.
        skew = 61 * 60_000;
        yield* TestClock.adjust("30 seconds").pipe(
          Effect.provideService(Clock.Clock, base)
        );

        assert.ok(
          yield* eventually(
            Effect.sync(
              () =>
                states
                  .at(-1)
                  ?.some(
                    (at) =>
                      at.startsWith("open.window.") && !at.endsWith("normal")
                  ) ?? false
            )
          ),
          `the window left \`normal\` from the wall clock: ${JSON.stringify(states.at(-1))}`
        );
        yield* noDeadLetters;
      }).pipe(
        Effect.provide(bureauOver()),
        Effect.provideService(Clock.Clock, wall)
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );
});

const held = <L extends AnyActorLogic, E = never>(_logic: L) =>
  createEffectLogic({
    effect: Deferred.make<OutputFrom<L>, E>().pipe(
      Effect.flatMap(Deferred.await)
    ),
    schemas: { input: types<InputFrom<L>>() },
  });

const heldReviewMachine = () =>
  reviewMachine.provide({
    actions: { line: () => Effect.void, trip: () => Effect.void },
    actors: {
      capture: held(captureLogic),
      epilogue: held(epilogueLogic),
      file: held(fileLogic),
      fresh: held(freshLogic),
      probe: held(probeLogic),
      reconcile: held(reconcileLogic),
      refresh: held(refreshLogic),
      restore: held<typeof restoreLogic, RecordDamaged | SealNotFound>(
        restoreLogic
      ),
      settings: held(settingsLogic),
      transact: held(transactLogic),
      wake: held(wakeLogic),
    },
  });

const heldInput = (seal: Seal) => ({
  at: EpochMillis.make(DateTime.toEpochMillis(T0)),
  capture: undefined,
  id: seal.id,
  loadedAt: EpochMillis.make(DateTime.toEpochMillis(T0)),
  owed: false,
  quiet: true,
  seal,
  version: StoreVersion.make({ commit: null, ledger: null, seal: null }),
});

const liaison = SessionIdSchema.make("ses_selector_liaison");

const selectorSeal = () =>
  bareSeal({
    budgetMinutes: 10,
    createdAt: T0,
    deadline: DateTime.add(T0, { minutes: 10 }),
    id: freshId(),
    ownerSession: liaison,
  });

const launched = (call: string) => ({
  call: CallIdSchema.make(call),
  parent: liaison,
  type: "LAUNCH" as const,
});

const take = (call: string, requestId: string) => ({
  call: CallIdSchema.make(call),
  requestId: RequestIdSchema.make(requestId),
  type: "TAKE_ORIGIN" as const,
});

test("selectors: a live review's launches are plain data, kept with none open, and its stopped actor has none", () =>
  runPromise(
    Effect.gen(function* liveLaunches() {
      yield* TestClock.setTime(DateTime.toEpochMillis(T0));

      const seal = selectorSeal();

      const actor = yield* createEffectActor(heldReviewMachine(), {
        input: heldInput(seal),
      });

      assert.deepEqual(
        liveReviewLaunches(actor),
        Option.some({ id: seal.id, launches: [] })
      );
      assert.equal(hasLaunchesOf(actor), false);

      yield* sendAndAwait(actor, launched("first"));
      yield* sendAndAwait(actor, launched("second"));

      const live = Option.getOrThrow(liveReviewLaunches(actor));
      assert.deepEqual(
        live.launches.map((l) => [l.call, l.parent]),
        [
          ["first", liaison],
          ["second", liaison],
        ]
      );
      assert.equal(hasLaunchesOf(actor), true);

      yield* sendAndAwait(actor, { type: "YIELD" });

      assert.ok(
        Option.isNone(liveReviewLaunches(actor)),
        "a stopped actor serves no launches"
      );
      assert.equal(
        hasLaunchesOf(actor),
        true,
        "hasLaunchesOf adds no liveness filter of its own: the caller's lookup decides"
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("selectors: a take acknowledges only its own request, once per origin, and a stopped actor acknowledges none", () =>
  runPromise(
    Effect.gen(function* origins() {
      yield* TestClock.setTime(DateTime.toEpochMillis(T0));

      const actor = yield* createEffectActor(heldReviewMachine(), {
        input: heldInput(selectorSeal()),
      });

      yield* sendAndAwait(actor, launched("one"));
      yield* sendAndAwait(actor, launched("two"));

      assert.equal(
        yield* tookOriginFrom(
          sendAndAwait(actor, take("one", "take-1")),
          RequestIdSchema.make("take-1")
        ),
        true
      );
      assert.equal(
        yield* tookOriginFrom(
          sendAndAwait(actor, take("one", "take-2")),
          RequestIdSchema.make("take-2")
        ),
        false,
        "a repeated take of a taken origin gets no receipt"
      );
      assert.equal(
        yield* tookOriginFrom(
          sendAndAwait(actor, take("absent", "take-3")),
          RequestIdSchema.make("take-3")
        ),
        false,
        "a take of a call never launched gets no receipt"
      );
      assert.equal(
        yield* tookOriginFrom(
          sendAndAwait(actor, take("two", "take-4")),
          RequestIdSchema.make("not-take-4")
        ),
        false,
        "another request's receipt is not this request's"
      );
      assert.equal(hasLaunchesOf(actor), false);

      const interrupted = yield* Effect.exit(
        tookOriginFrom(Effect.interrupt, RequestIdSchema.make("interrupted"))
      );

      assert.ok(
        Exit.hasInterrupts(interrupted),
        "interruption is not a false receipt"
      );

      yield* sendAndAwait(actor, { type: "YIELD" });
      assert.equal(
        yield* tookOriginFrom(
          sendAndAwait(actor, take("late", "take-5")),
          RequestIdSchema.make("take-5")
        ),
        false,
        "a send to a stopped actor is absence, not a failure"
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("selectors: the bulletin key is the committed seal by identity and the window leaf, overdue included", () =>
  runPromise(
    Effect.gen(function* bulletin() {
      yield* TestClock.setTime(DateTime.toEpochMillis(T0));

      const seal = selectorSeal();

      const actor = yield* createEffectActor(heldReviewMachine(), {
        input: heldInput(seal),
      });

      const opened = announced(actor.getSnapshot());
      assert.equal(opened.seal, seal);
      assert.equal(opened.window, "open.window.normal");
      assert.deepEqual(activeStatePaths(actor.getSnapshot()).toSorted(), [
        "open.hold.held",
        "open.settings.unloaded",
        "open.watch.armed",
        "open.window.normal",
        "open.work.idle",
      ]);

      yield* TestClock.adjust("12 minutes");

      const overdue = announced(actor.getSnapshot());
      assert.equal(overdue.window, "open.window.overdue");
      assert.equal(sameAnnouncement(opened, opened), true);
      assert.equal(
        sameAnnouncement(opened, overdue),
        false,
        "a new window leaf is announced again"
      );
      assert.equal(
        sameAnnouncement(opened, { ...opened, seal: Seal.make({ ...seal }) }),
        false,
        "an equal but new seal is announced again"
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("selectors: awaitReviewStopped outlasts idle, respects interruption, and resolves at yield or scope close", () =>
  runPromise(
    Effect.gen(function* stopped() {
      yield* TestClock.setTime(DateTime.toEpochMillis(T0));

      const actor = yield* createEffectActor(heldReviewMachine(), {
        input: heldInput(selectorSeal()),
      });

      yield* writerReaders.idle(actor);

      const waiting = yield* Effect.forkChild(awaitReviewStopped(actor), {
        startImmediately: true,
      });

      assert.equal(
        waiting.pollUnsafe(),
        undefined,
        "a resting Review writer is not stopped"
      );
      yield* Fiber.interrupt(waiting);
      assert.ok(Exit.hasInterrupts(yield* Fiber.await(waiting)));
      assert.equal(writerReaders.running(actor), true);

      const yielding = yield* Effect.forkChild(awaitReviewStopped(actor), {
        startImmediately: true,
      });

      yield* sendAndAwait(actor, { type: "YIELD" });
      assert.deepEqual(yield* Fiber.await(yielding), Exit.void);

      const stoppedWaiter = yield* Effect.forkChild(awaitReviewStopped(actor), {
        startImmediately: true,
      });

      assert.deepEqual(stoppedWaiter.pollUnsafe(), Exit.void);

      const scope = yield* Scope.fork(yield* Scope.Scope);

      const scoped = yield* createEffectActor(heldReviewMachine(), {
        input: heldInput(selectorSeal()),
      }).pipe(Scope.provide(scope));

      const closing = yield* Effect.forkChild(awaitReviewStopped(scoped), {
        startImmediately: true,
      });

      assert.equal(
        closing.pollUnsafe(),
        undefined,
        "subscribed before scope close"
      );
      yield* Scope.close(scope, Exit.void);
      assert.deepEqual(yield* Fiber.await(closing), Exit.void);
      assert.equal(writerReaders.running(scoped), false);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
