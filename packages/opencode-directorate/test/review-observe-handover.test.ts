// Across a handover between activations, directorate_wait follows ReviewObservation.observe without retaking the writer.
// The Liaison wakes only when the run it waits for ends, the phase moves, or the seal is reported.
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
  Effect,
  Fiber,
  Layer,
  Option,
  Ref,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";

import { Dispatch } from "../src/feature/dispatch/lifecycle.ts";
import { finished } from "../src/feature/dispatch/settlement.ts";
import { platformLayer } from "../src/index.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { Host, Mailroom, reviewClaim } from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import type { Seal } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import {
  BackgroundWrite,
  ReviewDoor,
  ReviewObservation,
  ReviewReconciliation,
} from "../src/seal/seal.ts";
import { bureauLayer, ReviewBureau } from "../src/workflow/review/review.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";
import { processClaims } from "./process-claims.ts";
import { wallSleep } from "./wall-sleep.ts";

afterEach(verifyLogs);

const stateDir = mkdtempSync(path.join(tmpdir(), "directorate-observe-"));

after(() => rmSync(stateDir, { force: true, recursive: true }));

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
  bureauLayer.pipe(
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
          ReviewBureau.use((b) => b.activeSeal.claimed(id)).pipe(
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

      yield* Effect.promise(() => delay(50));
      yield* TestClock.adjust("2 seconds");
      yield* Effect.promise(() => delay(50));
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
        yield* Effect.promise(() => delay(40));
      }

      const seen = yield* Effect.raceFirst(
        Fiber.join(waiter),
        Effect.promise(() => delay(1000)).pipe(
          Effect.andThen(Effect.die("the waiter did not wake"))
        )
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
      yield* ReviewBureau.use((b) => b.adopt(id)).pipe(Effect.provide(there));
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

      const line = ReviewBureau.use((b) => b.settingsLine(id));

      yield* ReviewBureau.use((b) => b.adopt(id)).pipe(Effect.provide(here));
      assert.ok(
        Option.isSome(yield* line.pipe(Effect.provide(here))),
        "served here"
      );

      // The other activation takes the review over: the actor here stops.
      yield* ReviewBureau.use((b) => b.adopt(id)).pipe(Effect.provide(there));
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
