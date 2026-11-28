// The Sessions port's conformance suite: the contract of the members the live Review actor will provide (`observe`, the
// launch origins, `memo`, ActiveSeal's `quiesced` and `claimed`), checked against any implementation. Today's lock-based
// door runs it in sessions-port.test.ts; the actor-backed layer runs the same suite when it replaces it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { Plugin } from "@opencode/plugin/effect";
import {
  Data,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Queue,
  Ref,
  Stream,
} from "effect";
import type { Layer } from "effect";
import { TestClock } from "effect/testing";

import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { ActiveSeal, Records } from "../src/records/records.ts";
import { Seal } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { BackgroundWrite, Sessions } from "../src/seal/seal.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { runPromise } from "./logs.ts";

/** What an implementation of the port must provide for the suite: the port, records' view of it, and the store. */
export type PortServices = Sessions | ActiveSeal | Records;

/** Builds the implementation under test over a host and a state directory, as the plugin's composition root would. */
export type MakePortLayer = <E>(
  host: Plugin.Context,
  stateDir: string
) => Layer.Layer<PortServices, E>;

/** A failure a memo's load reports, so the suite can tell it from the port's own. */
class LoadFailed extends Data.TaggedError("LoadFailed")<{
  readonly attempt: number;
}> {}

const LEAD = SessionIdSchema.make("ses_port-lead");

/** The budget clock's start for the suite's seals. */
const T0 = DateTime.makeUnsafe("2026-03-03T09:00:00.000Z");

let unique = 0;

const freshSeal = () =>
  SealIdSchema.make(
    `directorate-20260303090000-${(unique += 1).toString(16).padStart(6, "0")}`
  );

/** The host as far as Sessions reaches it: session records, instruction entries, interrupts, and notices. */
const makeHost = () => {
  const entries = new Map<string, Map<string, string>>();

  // SAFETY: Sessions touches only the session domain below, and a live review's watch where this host runs: its
  // sessions run elsewhere, so it wakes none of them.
  return Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: "/port-host" },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          agent: "directorate_liaison",
          id: sessionID,
          location: { directory: "/port" },
          time: {},
        }),
      instructions: {
        entry: {
          list: ({ sessionID }: { sessionID: string }) =>
            Effect.sync(() =>
              [...(entries.get(sessionID) ?? [])].map(([key, value]) => ({
                key,
                value,
              }))
            ),
          put: (e: { key: string; sessionID: string; value: string }) =>
            Effect.sync(() => {
              const map = entries.get(e.sessionID) ?? new Map<string, string>();
              entries.set(e.sessionID, map.set(e.key, e.value));
            }),
          remove: (e: { key: string; sessionID: string }) =>
            Effect.sync(() => {
              entries.get(e.sessionID)?.delete(e.key);
            }),
        },
      },
      interrupt: () => Effect.void,
      synthetic: () => Effect.void,
    },
  });
};

/** An open review stored under the state directory: its budget runs `minutes` from `at`. */
const storeSeal = (at: DateTime.Utc, minutes: number) =>
  Effect.gen(function* stored() {
    const store = yield* Records;
    const id = freshSeal();

    const seal = bareSeal({
      budgetMinutes: minutes,
      createdAt: at,
      deadline: DateTime.add(at, { minutes }),
      id,
      ownerSession: LEAD,
    });

    yield* store.create(id, store.saveBoth(seal, emptyLedger));

    return seal;
  });

/** Waits long enough of real time that the next write to a record shows a new modification time. */
const tick = Effect.promise(() => delay(5));

/**
 * Registers the suite under `name` for the implementation `makeLayer` builds. Each test builds it afresh, over a new
 * host and the suite's state directory.
 */
export const sessionsPortSuite = (name: string, makeLayer: MakePortLayer) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), "directorate-port-"));

  after(() => rmSync(stateDir, { force: true, recursive: true }));

  const run = <A, E>(body: Effect.Effect<A, E, PortServices>) =>
    runPromise(
      body.pipe(Effect.provide(makeLayer(makeHost(), stateDir)), Effect.scoped)
    );

  test(`${name}: observe shows the committed seal first, again after each committed change, and ends on the reported seal`, () =>
    run(
      Effect.gen(function* observed() {
        yield* TestClock.setTime(DateTime.toEpochMillis(T0));
        const sessions = yield* Sessions;
        const seal = yield* storeSeal(T0, 60);
        const seen = yield* Queue.unbounded<Seal>();

        const watching = yield* sessions.observe(seal.id).pipe(
          Stream.runForEach((o) => Queue.offer(seen, o.seal)),
          Effect.forkChild
        );

        const next = TestClock.adjust("1 second").pipe(
          Effect.andThen(Queue.take(seen))
        );

        const first = yield* Queue.take(seen);

        assert.equal(first.description, "d");

        yield* tick;
        yield* sessions.mutate(seal.id, BackgroundWrite.make({}), (review) =>
          Effect.succeed({
            out: undefined,
            seal: Seal.make({ ...review.seal, description: "changed" }),
          })
        );

        const changed = yield* next;

        assert.equal(changed.description, "changed");

        yield* tick;
        yield* sessions.mutate(seal.id, BackgroundWrite.make({}), (review) =>
          Effect.succeed({
            out: undefined,
            report: "# Directive",
            seal: Seal.make({ ...review.seal, reportedAt: T0 }),
          })
        );

        const reported = yield* next;

        assert.ok(reported.reportedAt, "the reported seal is shown");
        yield* Fiber.join(watching);
        assert.equal(yield* Queue.size(seen), 0, "nothing after it");
      }).pipe(Effect.provide(TestClock.layer()))
    ));

  test(`${name}: observe shows the same seal again when its budget phase moves on`, () =>
    run(
      Effect.gen(function* phases() {
        yield* TestClock.setTime(DateTime.toEpochMillis(T0));
        const sessions = yield* Sessions;
        // Ten minutes: drain from minute 5, locked at minute 10.
        const seal = yield* storeSeal(T0, 10);
        const seen = yield* Queue.unbounded<string>();

        yield* sessions.observe(seal.id).pipe(
          Stream.runForEach((o) => Queue.offer(seen, o.phase)),
          Effect.forkChild
        );

        assert.equal(yield* Queue.take(seen), "normal");
        yield* TestClock.adjust("5 minutes");
        assert.equal(yield* Queue.take(seen), "drain");
        yield* TestClock.adjust("5 minutes");
        assert.equal(yield* Queue.take(seen), "locked");
        yield* TestClock.adjust("1 minute");
        assert.equal(
          yield* Queue.size(seen),
          0,
          "an unchanged phase is not shown again"
        );
      }).pipe(Effect.provide(TestClock.layer()))
    ));

  test(`${name}: a launch origin is recorded per call, listed by its parent, and taken once; its seal lingers until then`, () =>
    run(
      Effect.gen(function* launches() {
        const sessions = yield* Sessions;
        const seal = freshSeal();
        const other = freshSeal();
        const parent = SessionIdSchema.make("ses_port-parent");
        const first = CallIdSchema.make("call-1");
        const second = CallIdSchema.make("call-2");

        yield* sessions.launch(first, seal, parent);
        yield* sessions.launch(second, other, parent);

        assert.deepEqual(
          [...(yield* sessions.launchesBy(parent))].toSorted(),
          [seal, other].toSorted()
        );
        assert.equal(
          (yield* sessions.launchesBy(SessionIdSchema.make("ses_port-none")))
            .size,
          0
        );
        assert.equal(yield* sessions.lingering(seal), true);
        assert.equal(yield* sessions.takeOrigin(first), seal);
        assert.equal(
          yield* sessions.takeOrigin(first),
          undefined,
          "taken once"
        );
        assert.equal(yield* sessions.lingering(seal), false);
        assert.deepEqual([...(yield* sessions.launchesBy(parent))], [other]);
      })
    ));

  test(`${name}: a memo keeps the first successful load, undefined included, never a failure, and forgets a reported review`, () =>
    run(
      Effect.gen(function* memo() {
        const sessions = yield* Sessions;
        const seal = yield* storeSeal(T0, 60);
        const loads = yield* Ref.make(0);
        const line = yield* sessions.memo<string | undefined>();

        const loading = (value?: string, fail = false) =>
          Ref.updateAndGet(loads, (n) => n + 1).pipe(
            Effect.flatMap((attempt) =>
              fail
                ? Effect.fail(new LoadFailed({ attempt }))
                : Effect.succeed(value)
            )
          );

        const failed = yield* line(seal.id, loading("x", true)).pipe(
          Effect.flip
        );

        assert.equal(failed.attempt, 1, "a failure is not kept");
        assert.equal(
          yield* line(seal.id, loading()),
          undefined,
          "undefined is kept"
        );
        assert.equal(
          yield* line(seal.id, loading("later")),
          undefined,
          "undefined is kept"
        );
        assert.equal(yield* Ref.get(loads), 2);

        // Two loads that race keep the first to finish.
        const other = yield* storeSeal(T0, 60);
        const slow = yield* Deferred.make<true>();

        const waiting = yield* line(
          other.id,
          Deferred.await(slow).pipe(Effect.as("slow"))
        ).pipe(Effect.forkChild);

        assert.equal(yield* line(other.id, loading("fast")), "fast");
        yield* Deferred.succeed(slow, true);
        assert.equal(yield* Fiber.join(waiting), "fast");

        // Reporting the review frees its entry.
        yield* sessions.close(Seal.make({ ...seal, reportedAt: T0 }));
        assert.equal(yield* line(seal.id, loading("fresh")), "fresh");
        assert.equal(
          yield* line(other.id, loading("no")),
          "fast",
          "others stay"
        );
      })
    ));

  test(`${name}: quiesced holds the review still: a write waits for the body, and the body's failure is its own`, () =>
    run(
      Effect.gen(function* quiesced() {
        const sessions = yield* Sessions;
        const records = yield* ActiveSeal;
        const seal = yield* storeSeal(T0, 60);
        const inBody = yield* Deferred.make<true>();
        const release = yield* Deferred.make<true>();
        const wrote = yield* Ref.make(false);

        const copying = yield* records
          .quiesced(
            seal.id,
            Deferred.succeed(inBody, true).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(Ref.get(wrote))
            )
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(inBody);

        const writing = yield* sessions
          .mutate(seal.id, BackgroundWrite.make({}), (review) =>
            Ref.set(wrote, true).pipe(
              Effect.as({
                out: undefined,
                seal: Seal.make({ ...review.seal, description: "after" }),
              })
            )
          )
          .pipe(Effect.forkChild);

        yield* Effect.promise(() => delay(120));
        assert.equal(yield* Ref.get(wrote), false, "the write waits");
        yield* Deferred.succeed(release, true);
        assert.equal(
          yield* Fiber.join(copying),
          false,
          "the body saw no write"
        );
        yield* Fiber.join(writing);
        assert.equal(yield* Ref.get(wrote), true);

        const failure = yield* records
          .quiesced(seal.id, Effect.fail(new LoadFailed({ attempt: 9 })))
          .pipe(Effect.flip);

        assert.ok(failure instanceof LoadFailed);
      })
    ));

  test(`${name}: a review is claimed while the door writes it or a session is bound to it, and not otherwise`, () =>
    run(
      Effect.gen(function* claimed() {
        const sessions = yield* Sessions;
        const records = yield* ActiveSeal;
        const seal = yield* storeSeal(T0, 60);
        const inside = yield* Deferred.make<true>();
        const release = yield* Deferred.make<true>();

        assert.equal(yield* records.claimed(seal.id), false);

        const writing = yield* sessions
          .mutate(seal.id, BackgroundWrite.make({}), () =>
            Deferred.succeed(inside, true).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({ out: undefined })
            )
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(inside);
        assert.equal(yield* records.claimed(seal.id), true);
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(writing);
        assert.equal(yield* records.claimed(seal.id), false);

        yield* sessions.bind(LEAD, seal.id);
        assert.equal(yield* records.claimed(seal.id), true);
      })
    ));
};
