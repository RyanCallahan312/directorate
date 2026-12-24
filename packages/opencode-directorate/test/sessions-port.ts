import { test } from "bun:test";
// The Review port conformance suite, run against the live bureau in review-actor-port.test.ts.
import assert from "node:assert/strict";

import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  Schema,
  Struct,
  Data,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Latch,
  Queue,
  Ref,
  Stream,
} from "effect";
import type { Layer } from "effect";
import { TestClock } from "effect/testing";

import { LaunchOrigins, ReviewObservation } from "../src/dispatch/dispatch.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import {
  ActiveSeal,
  RecordCommit,
  RecordCreation,
} from "../src/records/records.ts";
import type { Records } from "../src/records/records.ts";
import { Seal } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import {
  BackgroundWrite,
  ReviewDoor,
  SessionRouting,
} from "../src/seal/seal.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { runPromise } from "./logs.ts";
import * as Scratch from "./scratch.ts";

/** The ports exercised together, records' view of the live review, and the store. */
export type PortServices =
  | ReviewDoor
  | ReviewObservation
  | LaunchOrigins
  | SessionRouting
  | ActiveSeal
  | RecordCommit
  | RecordCreation
  | Records;

/** Builds the implementation under test over a host and a state directory, as the plugin's composition root would. */
export type MakePortLayer<E = never> = (
  host: Plugin.Context,
  stateDir: string
) => Layer.Layer<PortServices, E>;

/** A failure a quiesced body reports, so the suite can tell it from the port's own. */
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

/** The host as far as the Review ports reach it: session records, instruction entries, interrupts, and notices. */
const makeHost = () => {
  const entries = new Map<string, Map<string, string>>();

  // SAFETY: The Review ports touch only the session domain below, and a live review's watch where this host runs: its
  // sessions run elsewhere, so it wakes none of them.
  return fromPartial<Plugin.Context>({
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
            Effect.sync(() => {
              const entriesItems = entries.get(sessionID) ?? [];

              return [...entriesItems].map(([key, value]) => ({
                key,
                value,
              }));
            }),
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
const storeSeal = Effect.fnUntraced(function* stored(
  at: DateTime.Utc,
  minutes: number
) {
  const { create } = yield* RecordCreation;
  const { commit } = yield* RecordCommit;
  const id = freshSeal();

  const seal = bareSeal({
    budgetMinutes: minutes,
    createdAt: at,
    deadline: DateTime.add(at, { minutes }),
    id,
    ownerSession: LEAD,
  });

  yield* create(id, commit(id, { ledger: emptyLedger, out: undefined, seal }));

  return seal;
});

/**
 * Registers the suite under `name` for the implementation `makeLayer` builds. Each test builds it afresh, over a new
 * host and the suite's state directory.
 */
export const sessionsPortSuite = <LE>(
  name: string,
  makeLayer: MakePortLayer<LE>
) => {
  const stateDir = Scratch.makeSuiteDir("directorate-port-");

  const run = async <A, E>(body: Effect.Effect<A, E, PortServices>) =>
    await runPromise(
      body.pipe(Effect.provide(makeLayer(makeHost(), stateDir)), Effect.scoped)
    );

  test(`${name}: observe shows the committed seal first, again after each committed change, and ends on the reported seal`, async () => {
    await run(
      Effect.gen(function* observed() {
        yield* TestClock.setTime(DateTime.toEpochMillis(T0));
        const door = yield* ReviewDoor;
        const observation = yield* ReviewObservation;
        const seal = yield* storeSeal(T0, 60);
        const seen = yield* Queue.unbounded<Seal>();

        const watching = yield* observation.observe(seal.id).pipe(
          Stream.runForEach((o) => Queue.offer(seen, o.seal)),
          Effect.forkChild
        );

        const next = TestClock.adjust("1 second").pipe(
          Effect.andThen(Queue.take(seen))
        );

        const first = yield* Queue.take(seen);

        assert.equal(first.description, "d");

        yield* door.mutate(seal.id, BackgroundWrite.make({}), (review) =>
          Effect.succeed({
            out: undefined,
            seal: Seal.make(
              Struct.assign(review.seal, { description: "changed" } as const)
            ),
          })
        );

        const changed = yield* next;

        assert.equal(changed.description, "changed");

        yield* door.mutate(seal.id, BackgroundWrite.make({}), (review) =>
          Effect.succeed({
            out: undefined,
            report: "# Directive",
            seal: Seal.make(Struct.assign(review.seal, { reportedAt: T0 })),
          })
        );

        const reported = yield* next;

        assert.ok(reported.reportedAt, "the reported seal is shown");
        yield* Fiber.join(watching);
        assert.equal(yield* Queue.size(seen), 0, "nothing after it");
      }).pipe(Effect.provide(TestClock.layer()))
    );
  });

  test(`${name}: observe shows the same seal again when its budget phase moves on`, async () => {
    await run(
      Effect.gen(function* phases() {
        yield* TestClock.setTime(DateTime.toEpochMillis(T0));
        const observation = yield* ReviewObservation;
        // Ten minutes: drain from minute 5, locked at minute 10.
        const seal = yield* storeSeal(T0, 10);
        const seen = yield* Queue.unbounded<string>();

        yield* observation.observe(seal.id).pipe(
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
    );
  });

  test(`${name}: a launch origin is recorded per call, listed by its parent, and taken once; its seal lingers until then`, async () => {
    await run(
      Effect.gen(function* launches() {
        const door = yield* ReviewDoor;
        const origins = yield* LaunchOrigins;
        // An origin is the review's own: both seals are stored.
        const seal = (yield* storeSeal(T0, 60)).id;
        const other = (yield* storeSeal(T0, 60)).id;
        const parent = SessionIdSchema.make("ses_port-parent");
        const first = CallIdSchema.make("call-1");
        const second = CallIdSchema.make("call-2");

        // A launch is recorded once the registration's write ran on its review, which then runs here.
        for (const id of [seal, other]) {
          yield* door.mutate(id, BackgroundWrite.make({}), () =>
            Effect.succeed({ out: undefined })
          );
        }

        yield* origins.launch(first, seal, parent);
        yield* origins.launch(second, other, parent);

        assert.deepEqual(
          [...(yield* origins.launchesBy(parent))].toSorted(),
          [seal, other].toSorted()
        );
        assert.equal(
          (yield* origins.launchesBy(SessionIdSchema.make("ses_port-none")))
            .size,
          0
        );
        assert.equal(yield* origins.lingering(seal), true);
        assert.equal(yield* origins.takeOrigin(first), seal);
        assert.equal(yield* origins.takeOrigin(first), undefined, "taken once");
        assert.equal(yield* origins.lingering(seal), false);
        assert.deepEqual([...(yield* origins.launchesBy(parent))], [other]);
      })
    );
  });

  test(`${name}: quiesced holds the review still: a write waits for the body, and the body's failure is its own`, async () => {
    await run(
      Effect.gen(function* quiesced() {
        const door = yield* ReviewDoor;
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

        const writing = yield* door
          .mutate(seal.id, BackgroundWrite.make({}), (review) =>
            Ref.set(wrote, true).pipe(
              Effect.as({
                out: undefined,
                seal: Seal.make(
                  Struct.assign(review.seal, { description: "after" } as const)
                ),
              })
            )
          )
          .pipe(Effect.forkChild({ startImmediately: true }));

        try {
          yield* Effect.yieldNow;

          assert.equal(yield* Ref.get(wrote), false, "the write waits");
        } finally {
          yield* Deferred.succeed(release, true);
        }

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

        assert.ok(Schema.is(Schema.instanceOf(LoadFailed))(failure));
      })
    );
  });

  test(`${name}: a posted write's completion waits for its callback to exit`, async () => {
    await run(
      Effect.gen(function* posted() {
        const door = yield* ReviewDoor;
        const seal = yield* storeSeal(T0, 60);
        const entered = yield* Latch.make();
        const release = yield* Latch.make();

        const { afterHandled } = yield* door.post(
          seal.id,
          BackgroundWrite.make({}),
          () => Effect.succeed({ out: "written" }),
          () => entered.open.pipe(Effect.andThen(release.await))
        );

        try {
          yield* entered.await;

          const waiter = yield* Effect.forkChild(afterHandled, {
            startImmediately: true,
          });

          assert.equal(
            waiter.pollUnsafe(),
            undefined,
            "callback is still held"
          );
          yield* release.open;
          assert.equal(yield* Fiber.join(waiter), "written");
        } finally {
          yield* release.open;
        }
      })
    );
  });

  test(`${name}: a review is claimed while its writer runs or a session is bound to it, and not otherwise`, async () => {
    await run(
      Effect.gen(function* claimed() {
        const door = yield* ReviewDoor;
        const routing = yield* SessionRouting;
        const records = yield* ActiveSeal;
        const seal = yield* storeSeal(T0, 60);
        const bound = yield* storeSeal(T0, 60);
        const inside = yield* Deferred.make<true>();
        const release = yield* Deferred.make<true>();

        assert.equal(yield* records.claimed(seal.id), false);

        const writing = yield* door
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
        assert.equal(
          yield* records.claimed(seal.id),
          true,
          "its writer runs on after the write"
        );

        assert.equal(yield* records.claimed(bound.id), false);
        yield* routing.hintSession(LEAD, bound.id);
        assert.equal(yield* records.claimed(bound.id), true);
      })
    );
  });
};
