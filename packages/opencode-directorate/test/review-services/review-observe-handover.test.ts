import { afterAll, afterEach, test } from "bun:test";
// Across a handover between activations, directorate_wait follows ReviewObservation.observe without retaking the writer.
// The Liaison wakes only when the run it waits for ends, the phase moves, or the seal is reported.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  setTimeout as delay,
  setImmediate as turn,
} from "node:timers/promises";

import type { Plugin } from "@opencode/plugin/effect";
import {
  Cause,
  Clock,
  ConfigProvider,
  Context,
  DateTime,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Stream,
} from "effect";
import { badArgument } from "effect/PlatformError";
import { TestClock } from "effect/testing";

import { platformLayer } from "../../src/composition.ts";
import { Dispatch } from "../../src/feature/dispatch/lifecycle.ts";
import { finished } from "../../src/feature/dispatch/settlement.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import {
  ChangeBulletin,
  Host,
  Mailroom,
  reviewClaim,
} from "../../src/platform/platform.ts";
import { RecordDamaged } from "../../src/records/record-errors.ts";
import { ActiveSeal, Records } from "../../src/records/records.ts";
import { Seal } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import {
  BackgroundWrite,
  ReviewDoor,
  ReviewObservation,
  ReviewReconciliation,
} from "../../src/seal/seal.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { SettingsLine } from "../../src/workflow/review/settings-line.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { processClaims } from "../process-claims.ts";
import { wallSleep } from "../wall-sleep.ts";

afterEach(verifyLogs);

const stateDir = mkdtempSync(path.join(tmpdir(), "directorate-observe-"));

afterAll(() => rmSync(stateDir, { force: true, recursive: true }));

const LEAD = SessionIdSchema.make("ses_observe-lead");
const CHILD = SessionIdSchema.make("ses_observe-child");
const T0 = DateTime.makeUnsafe("2026-05-05T09:00:00.000Z");

/** The host as far as the bureau reaches it here. */
const makeHost = () =>
  // SAFETY: the bureau touches only the session domain below in these tests.
  Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: "/observe" },
    session: {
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

/** One activation's bureau over this file's own temporary state directory, never the user's. */
const activation = () =>
  reviewLayer.pipe(
    Layer.provideMerge(Layer.succeed(Host, makeHost())),
    Layer.provideMerge(platformLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
      )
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

/** Whether the waited run ended in `seal`. */
const runEnded = (seal: Seal) =>
  seal.children.some(
    (child) => child.call === "call-observe" && child.status !== "running"
  );

const observed = (id: SealId) =>
  Stream.unwrap(
    ReviewObservation.use((observation) =>
      Effect.succeed(observation.observe(id))
    )
  );

const observationCase = (id: SealId) =>
  Effect.gen(function* observationFixture() {
    yield* TestClock.setTime(DateTime.toEpochMillis(T0));
    const here = yield* Layer.build(activation());
    const store = yield* Records.pipe(Effect.provide(here));
    const claims = yield* processClaims.pipe(Effect.provide(here));
    const { epoch } = yield* Mailroom.pipe(Effect.provide(here));

    const key = reviewClaim(id);

    const seal = bareSeal({
      budgetMinutes: 10,
      createdAt: T0,
      deadline: DateTime.add(T0, { minutes: 10 }),
      id,
      ownerSession: LEAD,
    });

    yield* store.create(id, store.saveBoth(seal, emptyLedger));

    const claim = (holder: string) =>
      claims.claim(key, holder, epoch, () =>
        Promise.reject(new Error("observer requested handover"))
      );

    const start = observed(id).pipe(
      Stream.provideContext(here),
      Stream.toQueue({ capacity: "unbounded" })
    );

    return { claim, claims, epoch, here, key, seal, start, store };
  });

const withinObservation = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  missing: string
) =>
  Effect.raceFirst(
    effect,
    wallSleep(750).pipe(Effect.andThen(Effect.die(new Error(missing))))
  );

const beforeAdvance = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(
    effect.pipe(Effect.asSome),
    wallSleep(500).pipe(Effect.as(Option.none<A>()))
  );

test("an initially unheld observation adopts without advancing the clock", () =>
  runPromise(
    Effect.gen(function* firstAdoption() {
      const id = SealIdSchema.make("directorate-20260505090000-000285");
      const { claims, epoch, key, start } = yield* observationCase(id);

      assert.equal(yield* claims.holderOf(key), undefined);

      const seen = yield* start;
      const immediate = yield* beforeAdvance(Queue.take(seen));

      if (Option.isNone(immediate)) {
        yield* TestClock.adjust("1 second");
      }

      const first = Option.isSome(immediate)
        ? immediate.value
        : yield* withinObservation(
            Queue.take(seen),
            "no adoption even after grace"
          );

      assert.equal(first.seal.id, id);
      assert.equal((yield* claims.holderOf(key))?.epoch, epoch);
      assert.ok(
        Option.isSome(immediate),
        "opening adopted only after the grace clock advanced"
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("a writer lost after following gets the full grace before local adoption", () =>
  runPromise(
    Effect.gen(function* lossGrace() {
      const id = SealIdSchema.make("directorate-20260505090000-000293");
      const { claim, claims, key, start } = yield* observationCase(id);
      const clock = yield* Clock.Clock;
      const grace = yield* Queue.unbounded<number>();

      // The remote phase timer is minutes away. Observe the shorter delay
      // entering the test clock so the 999 ms check cannot run before grace arms.
      const observedClock = {
        ...clock,
        sleep: (duration: Duration.Duration) => {
          const millis = Duration.toMillis(duration);
          const sleep = clock.sleep(duration);

          return millis < 60_000
            ? Queue.offer(grace, millis).pipe(Effect.andThen(sleep))
            : sleep;
        },
      };

      const nextGrace = withinObservation(
        Queue.take(grace),
        "observer did not arm grace after losing the writer"
      );

      yield* claim("departing");

      const seen = yield* start.pipe(
        Effect.provideService(Clock.Clock, observedClock)
      );

      assert.equal(
        (yield* withinObservation(
          Queue.take(seen),
          "missing remote first read"
        )).seal.id,
        id
      );
      assert.equal((yield* claims.holderOf(key))?.holder, "departing");

      assert.equal(yield* claims.release(key, "departing"), true);
      yield* claims.announce(key);
      assert.equal(yield* nextGrace, 1000);
      yield* TestClock.adjust("999 millis");

      const early = yield* Queue.poll(seen);

      assert.ok(Option.isNone(early), "adopted before grace expired");
      assert.equal(
        yield* claims.holderOf(key),
        undefined,
        "adopted before grace expired"
      );

      yield* claim("arriving");
      yield* claims.announce(key);
      assert.equal(
        (yield* withinObservation(
          Queue.take(seen),
          "grace ignored the successor's announcement"
        )).seal.id,
        id
      );
      assert.equal((yield* claims.holderOf(key))?.holder, "arriving");

      assert.equal(yield* claims.release(key, "arriving"), true);
      yield* claims.announce(key);
      assert.equal(yield* nextGrace, 1000);
      yield* TestClock.adjust("1 second");
      assert.equal(
        (yield* withinObservation(
          Queue.take(seen),
          "no local adoption at grace expiry"
        )).seal.id,
        id
      );
      assert.ok(yield* claims.holderOf(key));
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("a remote announcement from changed custody starts a fresh store read", () =>
  runPromise(
    Effect.gen(function* remoteCustody() {
      const id = SealIdSchema.make("directorate-20260505090000-001162");
      const { claim, claims, key, start } = yield* observationCase(id);

      yield* claim("first");

      const seen = yield* start;

      const first = yield* withinObservation(
        Queue.take(seen),
        "missing the first holder's read"
      );

      assert.equal(yield* claims.release(key, "first"), true);
      yield* claim("successor");
      yield* claims.announce(key);

      const announced = yield* beforeAdvance(Queue.take(seen));

      if (Option.isNone(announced)) {
        yield* TestClock.adjust("5 minutes");
      }

      const successor = Option.isSome(announced)
        ? announced.value
        : yield* withinObservation(
            Queue.take(seen),
            "missing read at the next boundary"
          );

      assert.deepEqual(successor.seal, first.seal);
      assert.notEqual(
        successor.seal,
        first.seal,
        "a new holder opens the store instead of using the first holder's cached object"
      );
      assert.equal(
        successor.phase,
        "normal",
        "the successor must be read on the bulletin, before the phase boundary"
      );
      assert.equal((yield* claims.holderOf(key))?.holder, "successor");

      yield* TestClock.adjust("5 minutes");

      const drain = yield* withinObservation(
        Queue.take(seen),
        "the successor's silence hid the phase boundary"
      );

      assert.equal(drain.phase, "drain");
      assert.equal(
        drain.seal,
        successor.seal,
        "a phase wake with the same version uses the successor's cached seal"
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test(
  "a failed observer version probe falls through, but a failed committed read fails the stream",
  { timeout: 3000 },
  () =>
    runPromise(
      Effect.gen(function* remoteReadFailures() {
        const id = SealIdSchema.make("directorate-20260505090000-001163");
        const { claim, here, key, seal, store } = yield* observationCase(id);

        const probeFailure = badArgument({
          description: "injected observer version probe failure",
          method: "stat",
          module: "FileSystem",
        });

        const readFailure = new RecordDamaged({
          id,
          what: "injected committed read failure",
        });

        const reads: string[] = [];
        let failOpen = false;

        const records = Records.of({
          ...store,
          open: (sealId) =>
            Effect.suspend(() => {
              reads.push("open");

              return failOpen ? Effect.fail(readFailure) : store.open(sealId);
            }),
          version: () =>
            Effect.suspend(() => {
              reads.push("probe");

              return Effect.fail(probeFailure);
            }),
        });

        yield* claim("read-failure-remote");

        const ports = yield* Layer.build(
          reviewLayer.pipe(
            Layer.provide(
              Layer.succeedContext(Context.add(here, Records, records))
            )
          )
        );

        const bulletin = yield* ChangeBulletin.pipe(Effect.provide(here));

        const seen = yield* observed(id).pipe(
          Stream.provideContext(ports),
          Stream.toQueue({ capacity: "unbounded" })
        );

        assert.deepEqual((yield* Queue.take(seen)).seal, seal);
        assert.deepEqual(reads, ["probe", "open"]);

        failOpen = true;
        yield* bulletin.announce(key);

        assert.equal(yield* Queue.take(seen).pipe(Effect.flip), readFailure);
        assert.deepEqual(reads, ["probe", "open", "probe", "open"]);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )
);

test("an observation emits committed changes and phase-only changes through the reported seal", () =>
  runPromise(
    Effect.gen(function* committedPhaseStream() {
      const id = SealIdSchema.make("directorate-20260505090000-001251");

      const { claim, claims, key, seal, start, store } =
        yield* observationCase(id);

      yield* claim("remote-writer");

      const seen = yield* start;

      const next = withinObservation(
        Queue.take(seen),
        "missing committed or phase-only emission"
      );

      const first = yield* next;
      assert.equal(first.seal.description, seal.description);
      assert.equal(first.phase, "normal");

      yield* wallSleep(10);

      const changed = Seal.make({ ...seal, description: "committed change" });

      yield* store.save(changed);
      yield* claims.announce(key);

      const committed = yield* next;
      assert.equal(committed.seal.description, changed.description);
      assert.equal(committed.phase, "normal");

      yield* TestClock.adjust("5 minutes");

      const phaseOnly = yield* beforeAdvance(Queue.take(seen));

      yield* wallSleep(10);
      yield* store.save(Seal.make({ ...changed, reportedAt: T0 }));
      yield* claims.announce(key);

      const draining = Option.isSome(phaseOnly) ? phaseOnly.value : yield* next;

      assert.equal(draining.phase, "drain");
      assert.equal(
        draining.seal.reportedAt,
        undefined,
        "the first drain emission must be phase-only, not the reported commit"
      );
      assert.equal(draining.seal, committed.seal);

      const terminal = yield* next;

      assert.deepEqual(terminal.seal.reportedAt, T0);
      assert.equal(terminal.phase, "drain");

      const end = yield* withinObservation(
        Effect.flip(Queue.take(seen)),
        "stream stayed open after its reported seal"
      );

      assert.ok(Cause.isDone(end));
      assert.equal((yield* claims.holderOf(key))?.holder, "remote-writer");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("a waiter spanning a handover between two activations wakes only once its run ends, and never takes the writer back", () =>
  runPromise(
    Effect.gen(function* handover() {
      yield* TestClock.setTime(
        DateTime.toEpochMillis(DateTime.add(T0, { minutes: 1 }))
      );

      const here = yield* Layer.build(activation());
      const there = yield* Layer.build(activation());
      const store = yield* Records.pipe(Effect.provide(here));
      const claims = yield* processClaims.pipe(Effect.provide(here));
      const thereEpoch = (yield* Mailroom.pipe(Effect.provide(there))).epoch;
      const id = SealIdSchema.make("directorate-20260505090000-0b5e17");

      yield* store.create(
        id,
        store.saveBoth(
          bareSeal({
            budgetMinutes: 60,
            children: [
              new Dispatch({
                agent: "directorate_auditor",
                call: CallIdSchema.make("call-observe"),
                prompt: "question: q",
                session: CHILD,
                startedAt: T0,
                status: "running",
              }),
            ],
            createdAt: T0,
            deadline: DateTime.add(T0, { minutes: 60 }),
            id,
            ownerSession: LEAD,
          }),
          emptyLedger
        )
      );

      // The Liaison waits here, as directorate_wait does, while its review's actor runs here.
      const woke = yield* Ref.make(false);
      const attached = yield* Ref.make(false);

      const waiter = yield* ReviewObservation.use((observation) =>
        observation.observe(id).pipe(
          Stream.tap(() => Ref.set(attached, true)),
          Stream.takeUntil(
            (seen) =>
              seen.seal.reportedAt !== undefined ||
              seen.phase !== "normal" ||
              runEnded(seen.seal)
          ),
          Stream.runLast
        )
      ).pipe(
        Effect.provide(here),
        Effect.tap(() => Ref.set(woke, true)),
        Effect.forkChild
      );

      // Its actor is up (not only claimed) before another activation asks for it: a handover asked while the holder
      // is still coming up is the Mailroom's to settle, and not what this test is about.
      assert.ok(yield* eventually(Ref.get(attached)), "the waiter sees it");
      assert.ok(
        yield* eventually(
          ActiveSeal.use((active) => active.claimed(id)).pipe(
            Effect.provide(here)
          )
        ),
        "the review's actor runs here"
      );

      // Another activation takes the writer over with a write that changes nothing the waiter waits for.
      yield* ReviewDoor.use((door) =>
        door.mutate(id, BackgroundWrite.make({}), () =>
          Effect.succeed({ out: undefined })
        )
      ).pipe(Effect.provide(there));

      yield* Effect.promise(() => delay(10));
      yield* TestClock.adjust("2 seconds");
      yield* Effect.promise(() => delay(10));
      assert.equal(yield* Ref.get(woke), false, "a handover is no change");

      // The other activation settles the run: the waiter wakes with it.
      yield* ReviewDoor.use((door) =>
        door.mutate(id, BackgroundWrite.make({}), ({ seal }) =>
          Effect.succeed({
            out: undefined,
            seal: finished(
              seal,
              CHILD,
              "completed",
              DateTime.add(T0, { minutes: 1 }),
              "execution"
            ),
          })
        )
      ).pipe(Effect.provide(there));

      // The writer is elsewhere, so the waiter reads the store again on its own clock (under 30 seconds of it in all,
      // before either review's own watch would look at the host).
      for (let tries = 0; tries < 25 && !(yield* Ref.get(woke)); tries += 1) {
        yield* TestClock.adjust("1 second");
        yield* Effect.promise(() => turn());
      }

      const seen = yield* Effect.raceFirst(
        Fiber.join(waiter),
        Effect.promise((signal) =>
          delay(1000, undefined, { ref: false, signal })
        ).pipe(Effect.andThen(Effect.die("the waiter did not wake")))
      );

      assert.ok(Option.isSome(seen) && runEnded(seen.value.seal));
      assert.equal(
        (yield* claims.holderOf(reviewClaim(id)))?.epoch,
        thereEpoch,
        "the waiter never took the writer back"
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("an observer in one activation wakes on a commit another activation's writer announces, with the clock standing still", () =>
  runPromise(
    Effect.gen(function* announced() {
      yield* TestClock.setTime(
        DateTime.toEpochMillis(DateTime.add(T0, { minutes: 1 }))
      );

      const here = yield* Layer.build(activation());
      const there = yield* Layer.build(activation());
      const store = yield* Records.pipe(Effect.provide(here));
      const claims = yield* processClaims.pipe(Effect.provide(here));
      const thereEpoch = (yield* Mailroom.pipe(Effect.provide(there))).epoch;
      const id = SealIdSchema.make("directorate-20260505090000-a11ced");

      yield* store.create(
        id,
        store.saveBoth(
          bareSeal({
            budgetMinutes: 60,
            children: [
              new Dispatch({
                agent: "directorate_auditor",
                call: CallIdSchema.make("call-observe"),
                prompt: "question: q",
                session: CHILD,
                startedAt: T0,
                status: "running",
              }),
            ],
            createdAt: T0,
            deadline: DateTime.add(T0, { minutes: 60 }),
            id,
            ownerSession: LEAD,
          }),
          emptyLedger
        )
      );

      // The other activation holds the review's writer before anyone here looks at it.
      yield* ReviewReconciliation.use((review) =>
        review.hydrateReview(id)
      ).pipe(Effect.provide(there));
      assert.equal(
        (yield* claims.holderOf(reviewClaim(id)))?.epoch,
        thereEpoch
      );

      const attached = yield* Ref.make(false);

      const waiter = yield* ReviewObservation.use((observation) =>
        observation.observe(id).pipe(
          Stream.tap(() => Ref.set(attached, true)),
          Stream.takeUntil((seen) => runEnded(seen.seal)),
          Stream.runLast
        )
      ).pipe(Effect.provide(here), Effect.forkChild);

      assert.ok(yield* eventually(Ref.get(attached)), "the waiter sees it");

      // The holder settles the run; no clock moves, so only its announcement can wake the waiter.
      yield* ReviewDoor.use((door) =>
        door.mutate(id, BackgroundWrite.make({}), ({ seal }) =>
          Effect.succeed({
            out: undefined,
            seal: finished(
              seal,
              CHILD,
              "completed",
              DateTime.add(T0, { minutes: 1 }),
              "execution"
            ),
          })
        )
      ).pipe(Effect.provide(there));

      const seen = yield* Effect.raceFirst(
        Fiber.join(waiter),
        wallSleep(2000).pipe(
          Effect.andThen(Effect.die("the waiter did not wake"))
        )
      );

      assert.ok(Option.isSome(seen) && runEnded(seen.value.seal));
      assert.equal(
        (yield* claims.holderOf(reviewClaim(id)))?.epoch,
        thereEpoch,
        "the waiter left the writer where it was"
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("after a handover, the activation that gave the review up never reaches the actor it stopped: its direct sends reach no one and claim nothing, and a reconcile brings a fresh actor up", () =>
  runPromise(
    Effect.gen(function* direct() {
      yield* TestClock.setTime(
        DateTime.toEpochMillis(DateTime.add(T0, { minutes: 1 }))
      );

      const here = yield* Layer.build(activation());
      const there = yield* Layer.build(activation());
      const store = yield* Records.pipe(Effect.provide(here));
      const claims = yield* processClaims.pipe(Effect.provide(here));
      const hereEpoch = (yield* Mailroom.pipe(Effect.provide(here))).epoch;
      const thereEpoch = (yield* Mailroom.pipe(Effect.provide(there))).epoch;
      const id = SealIdSchema.make("directorate-20260505090000-d1ec70");
      const key = reviewClaim(id);

      yield* store.create(
        id,
        store.saveBoth(
          bareSeal({
            budgetMinutes: 60,
            createdAt: T0,
            deadline: DateTime.add(T0, { minutes: 60 }),
            id,
            ownerSession: LEAD,
          }),
          emptyLedger
        )
      );

      const line = SettingsLine.use((review) => review.settingsLine(id));

      yield* ReviewReconciliation.use((review) =>
        review.hydrateReview(id)
      ).pipe(Effect.provide(here));
      assert.ok(
        Option.isSome(yield* line.pipe(Effect.provide(here))),
        "served here"
      );

      // The other activation takes the review over: the actor here stops.
      yield* ReviewReconciliation.use((review) =>
        review.hydrateReview(id)
      ).pipe(Effect.provide(there));
      assert.equal((yield* claims.holderOf(key))?.epoch, thereEpoch);

      // Here, the settings line reaches no one, and takes nothing back.
      assert.ok(Option.isNone(yield* line.pipe(Effect.provide(here))));
      assert.equal((yield* claims.holderOf(key))?.epoch, thereEpoch);

      // A reconcile asked here brings a fresh actor up here, which serves the line again.
      yield* ReviewReconciliation.use((reconciliation) =>
        reconciliation.reconcile(id)
      ).pipe(Effect.provide(here));
      assert.ok(
        yield* eventually(
          line.pipe(Effect.provide(here), Effect.map(Option.isSome))
        ),
        "a fresh actor serves it"
      );
      assert.equal((yield* claims.holderOf(key))?.epoch, hereEpoch);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
