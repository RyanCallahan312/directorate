// The events a review never got (its write cut off by a drain, a stand-down, or a handover) are owed to the tap of the
// Location that heard them: only a tap of that Location applies them again, so another Location's tap never claims,
// and pulls to its own activation, a review no demand of its own asked for (plan R2). The replay is bounded: with the
// gap it shares one SHARE_DEADLINE, so a new event never waits for them longer, and what it had no time for stays owed.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Location } from "@opencode/schema/location";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  PubSub,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";

import { reviewClaim, shipClaim } from "../../src/platform/claims.ts";
import { hostLocationKey } from "../../src/platform/host-record.ts";
import { Mailroom } from "../../src/platform/mailroom.ts";
import {
  oweEvent,
  OWED_FOR,
  takeOwed,
} from "../../src/platform/owed-events.ts";
import {
  Leased,
  Station,
  StationDuties,
  stationDuties,
} from "../../src/platform/station.ts";
import type { HostEvent } from "../../src/platform/station.ts";
import { SHARE_DEADLINE } from "../../src/platform/station/protocol.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { reload, repo, sealOf, settled, twoLocations } from "../harness.ts";
import { expectWarnings, runPromise } from "../logs.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";
import type { ProcessClaims } from "../process-claims.ts";

let unique = 0;

/** A host event: the fields the Station reads, and the session the review's share would look its review up by. */
const hostEvent = (type: string, sessionID = `ses_owed-${(unique += 1)}`) =>
  // SAFETY: the Station reads only `type`, `id`, and the session ids in `data` of a host event; the fake duties read
  // nothing else.
  Object.assign(Object.create(null) as HostEvent, {
    created: 0,
    data: { sessionID },
    id: `evt-owed-${(unique += 1)}`,
    type,
  });

const decodeId = Schema.decodeUnknownOption(
  Schema.Struct({ id: Schema.String })
);

const idOf = (event: HostEvent) =>
  Option.match(decodeId(event), { onNone: () => "", onSome: ({ id }) => id });

/** Lets every fiber the last step woke run as far as it can. */
const flush = Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));

/**
 * One activation of Location `location` over its own event stream: the lease is granted at once, the gap is `gap`
 * (nothing by default), and the review's share of each event is recorded with the test clock's time, after
 * `slow(event)`.
 */
const activate = (
  location: string,
  applied: Ref.Ref<readonly (readonly [id: string, at: number])[]>,
  slow: (event: HostEvent) => Effect.Effect<void> = () => Effect.void,
  gap: (resubscribed: boolean) => Effect.Effect<void> = () => Effect.void
) =>
  Effect.gen(function* activation() {
    const host = yield* PubSub.unbounded<HostEvent>();
    const scope = yield* Scope.make();

    const services = yield* Layer.buildWithScope(
      Station.layerAt(location).pipe(
        Layer.provideMerge(Mailroom.layer),
        Layer.provideMerge(writerCapabilities)
      ),
      scope
    );

    yield* Context.get(services, Station).start.pipe(
      Effect.provideService(
        StationDuties,
        stationDuties(
          Effect.succeed(Leased.make({ token: "granted" })),
          () => Effect.never,
          Effect.void,
          gap,
          Stream.unwrap(
            Effect.map(PubSub.subscribe(host), Stream.fromSubscription)
          ),
          () => Effect.void,
          (event) =>
            slow(event).pipe(
              Effect.andThen(Clock.currentTimeMillis),
              Effect.flatMap((at) =>
                Ref.update(applied, (seen) => [
                  ...seen,
                  [idOf(event), at] as const,
                ])
              )
            ),
          Effect.succeedNone,
          () => Effect.void
        )
      ),
      Scope.provide(scope)
    );

    return {
      close: Scope.close(scope, Exit.void),
      publish: (event: HostEvent) => PubSub.publish(host, event),
    };
  });

/** The Location key of a harness activation over `directory`. */
const keyOf = (directory: string) =>
  hostLocationKey(Schema.decodeSync(Location.Ref)({ directory }));

/** What a test's taps applied: each event's id, and when, on the test clock. */
const appliedLog = Ref.make<readonly (readonly [id: string, at: number])[]>([]);

/** Runs `effect` on the process-wide Claims table. */
const onClaims = <A>(effect: (claims: ProcessClaims) => Effect.Effect<A>) =>
  runPromise(useProcessClaims(effect).pipe(Effect.provide(writerCapabilities)));

const ids = (applied: Ref.Ref<readonly (readonly [string, number])[]>) =>
  Effect.map(Ref.get(applied), (seen) => seen.map(([id]) => id));

test("an event one Location's tap owes is applied again only by that Location's tap: another Location's tap neither applies nor takes it", () =>
  runPromise(
    Effect.gen(function* twoTaps() {
      const first = `loc-owed-first-${(unique += 1)}`;
      const second = `loc-owed-second-${(unique += 1)}`;
      const owed = hostEvent("session.execution.succeeded");
      const appliedFirst = yield* appliedLog;
      const appliedSecond = yield* appliedLog;

      yield* oweEvent(first, owed);

      // The other Location's tap subscribes and hears an event of its own.
      const b = yield* activate(second, appliedSecond);
      yield* flush;

      const own = hostEvent("session.idle");
      yield* b.publish(own);
      yield* flush;

      assert.deepEqual(
        yield* ids(appliedSecond),
        [idOf(own)],
        "another Location's tap never applies the event it does not owe"
      );

      // The owing Location's tap comes back: it applies the event as it subscribes.
      const a = yield* activate(first, appliedFirst);
      yield* flush;

      assert.deepEqual(
        yield* ids(appliedFirst),
        [idOf(owed)],
        "the owing Location's next tap applies it again"
      );
      assert.deepEqual(yield* takeOwed(first), [], "and it is owed no more");

      yield* a.close;
      yield* b.close;
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("an owed event whose Location never comes back is kept OWED_FOR at most", () =>
  runPromise(
    Effect.gen(function* aged() {
      const gone = `loc-owed-gone-${(unique += 1)}`;
      const stays = `loc-owed-stays-${(unique += 1)}`;
      const old = hostEvent("session.idle");
      const recent = hostEvent("session.idle");

      yield* oweEvent(gone, old);
      yield* TestClock.adjust(OWED_FOR);
      yield* oweEvent(stays, recent);

      assert.deepEqual(yield* takeOwed(gone), [], "past OWED_FOR, it goes");
      assert.deepEqual(
        (yield* takeOwed(stays)).map(({ event }) => event),
        [recent],
        "a younger one stays"
      );
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("owed payload expires at ten minutes while its writer reconciliation mark remains", () =>
  runPromise(
    Effect.gen(function* expiryAndMark() {
      const location = `loc-expiry-${(unique += 1)}`;

      const claim = reviewClaim(
        SealIdSchema.make("directorate-20260101000000-101010")
      );

      const event = hostEvent("session.idle");

      yield* useProcessClaims((carryover) => carryover.oweReconcile(claim));
      yield* oweEvent(location, event);
      yield* TestClock.adjust(Duration.minutes(10));
      assert.deepEqual(yield* takeOwed(location), []);
      assert.equal(
        yield* useProcessClaims((carryover) => carryover.takeReconcile(claim)),
        true
      );
    }).pipe(Effect.provide([writerCapabilities, TestClock.layer()]))
  ));

test("interrupted replay restores the native owed rows ahead of new arrivals without refreshing them", () =>
  runPromise(
    Effect.gen(function* restoreRows() {
      const location = `loc-native-putback-${(unique += 1)}`;
      const applied = yield* appliedLog;

      const [first, second, later] = [1, 2, 3].map(() =>
        hostEvent("session.idle")
      );

      assert.ok(first && second && later);

      const at = yield* Clock.currentTimeMillis;
      yield* oweEvent(location, first);
      yield* oweEvent(location, second);

      const descriptor = Object.getOwnPropertyDescriptor(
        globalThis,
        Symbol.for("@rc312/opencode-directorate/owed-events@2")
      );

      assert.ok(descriptor);
      assert.deepEqual(
        [descriptor.enumerable, descriptor.writable, descriptor.configurable],
        [false, false, false]
      );
      const slot: unknown = descriptor.value;
      assert.ok(Predicate.hasProperty(slot, "layout"));
      assert.equal(slot.layout, 2);
      assert.ok(
        Predicate.hasProperty(slot, "entries") && Array.isArray(slot.entries)
      );
      const original = [...slot.entries];
      const a = yield* activate(location, applied, () => Effect.never);

      yield* flush;
      yield* TestClock.adjust("1 second");
      yield* oweEvent(location, later);
      yield* a.close;

      const restored = yield* takeOwed(location);
      assert.deepEqual(
        restored.map(({ at: stamp }) => stamp),
        [at, at, at + 1000]
      );
      assert.deepEqual(
        restored.map((row) => row.location),
        [location, location, location]
      );
      assert.equal(
        restored[0],
        original.find(
          (row) => Predicate.hasProperty(row, "event") && row.event === first
        )
      );
      assert.equal(
        restored[1],
        original.find(
          (row) => Predicate.hasProperty(row, "event") && row.event === second
        )
      );
      assert.equal(restored[0]?.event, first);
      assert.equal(restored[1]?.event, second);
      assert.equal(restored[2]?.event, later);
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("the gap and the replay share one SHARE_DEADLINE: the gap runs first, a new event waits for them 30 seconds at most, and what the replay had no time for stays owed for the next event", () => {
  expectWarnings(
    /the review's share of a session\.idle event failed or ran past 10s/u
  );

  return runPromise(
    Effect.gen(function* bounded() {
      const location = `loc-owed-bound-${(unique += 1)}`;
      const applied = yield* appliedLog;
      const owed = [1, 2, 3].map(() => hostEvent("session.idle"));
      const slowIds = new Set(owed.map(idOf));

      for (const event of owed) {
        yield* oweEvent(location, event);
      }

      const gaps = yield* Ref.make(0);

      // Each owed event's share takes 20 seconds; a new one's takes none.
      const a = yield* activate(
        location,
        applied,
        (event) =>
          slowIds.has(idOf(event)) ? Effect.sleep("20 seconds") : Effect.void,
        () => Ref.update(gaps, (count) => count + 1)
      );

      // The tap subscribes (and its replay starts) before the host sends the new event.
      yield* flush;

      const fresh = hostEvent("session.idle");
      yield* a.publish(fresh);

      const start = yield* Clock.currentTimeMillis;

      /** When the event `id` was applied, seconds after the start; none yet. */
      const appliedAt = (id: string) =>
        Effect.map(Ref.get(applied), (seen) =>
          Option.map(
            Option.fromNullishOr(seen.find(([at]) => at === id)),
            ([, at]) => (at - start) / 1000
          )
        );

      // The clock moves a settled second at a time, until the new event was applied.
      yield* flush;

      for (let second = 0; second < 90; second += 1) {
        if (Option.isSome(yield* appliedAt(idOf(fresh)))) {
          break;
        }

        yield* TestClock.adjust("1 second");
        yield* flush;
      }

      const waited = yield* appliedAt(idOf(fresh));

      assert.ok(
        Option.exists(
          waited,
          (seconds) => seconds <= Duration.toSeconds(SHARE_DEADLINE)
        ),
        `a new event waited ${Option.getOrUndefined(waited)}s for the replay and the gap: no more than ${Duration.toSeconds(SHARE_DEADLINE)}s`
      );
      assert.equal(
        yield* Ref.get(gaps),
        1,
        "the gap ran once, though the replay used the rest of the window"
      );
      assert.deepEqual(
        yield* ids(applied),
        [idOf(owed[0] ?? fresh), idOf(fresh)],
        "the first owed event was applied, the second cut at the deadline (it reconciles), and the new event went"
      );

      // The next event: the replay it waits for applies what the last one had no time for.
      const later = hostEvent("session.idle");
      yield* a.publish(later);
      yield* flush;

      for (let second = 0; second < 30; second += 1) {
        yield* TestClock.adjust("1 second");
        yield* flush;
      }

      assert.deepEqual(
        (yield* ids(applied)).slice(2),
        [idOf(owed[2] ?? fresh), idOf(later)],
        "the event left owed is applied before the next one"
      );
      assert.deepEqual(yield* takeOwed(location), [], "and nothing is owed");
      yield* a.close;
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("the gap is never starved: three owed events whose writes use the whole window (each waits 12 seconds behind a long filing) still leave the gap run, first, as the tap subscribes", () => {
  expectWarnings(
    /the review's share of a session\.idle event failed or ran past 6s/u
  );

  return runPromise(
    Effect.gen(function* starved() {
      const location = `loc-owed-starved-${(unique += 1)}`;
      const applied = yield* appliedLog;
      const owed = [1, 2, 3].map(() => hostEvent("session.idle"));
      const slowIds = new Set(owed.map(idOf));
      const gaps = yield* Ref.make<readonly number[]>([]);

      for (const event of owed) {
        yield* oweEvent(location, event);
      }

      const start = yield* Clock.currentTimeMillis;

      // Each owed event's write waits 12 seconds behind a long filing: the three use the whole window.
      const a = yield* activate(
        location,
        applied,
        (event) =>
          slowIds.has(idOf(event)) ? Effect.sleep("12 seconds") : Effect.void,
        () =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((at) =>
              Ref.update(gaps, (seen) => [...seen, (at - start) / 1000])
            )
          )
      );

      yield* flush;

      for (let second = 0; second < 30; second += 1) {
        yield* TestClock.adjust("1 second");
        yield* flush;
      }

      assert.deepEqual(
        yield* Ref.get(gaps),
        [0],
        "the gap ran once, at once, before the replay used the window"
      );
      assert.deepEqual(
        yield* ids(applied),
        owed.slice(0, 2).map(idOf),
        "the replay used the window: two writes went, the third was cut at what was left"
      );
      yield* a.close;
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("an owed event whose replay a stop interrupts before its write is posted stays owed, with those after it", () =>
  runPromise(
    Effect.gen(function* interrupted() {
      const location = `loc-owed-cut-${(unique += 1)}`;
      const applied = yield* appliedLog;
      const owed = [1, 2].map(() => hostEvent("session.idle"));

      for (const event of owed) {
        yield* oweEvent(location, event);
      }

      // The first owed event's write never gets posted before the activation closes.
      const a = yield* activate(location, applied, () => Effect.never);

      yield* flush;
      yield* TestClock.adjust("1 second");
      yield* flush;
      yield* a.close;

      assert.deepEqual(
        (yield* takeOwed(location)).map(({ event }) => idOf(event)),
        owed.map(idOf),
        "the event in hand is owed again, ahead of the one after it"
      );
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test(
  "end to end, two Locations: an event owed for a review of the first is never applied by the second's tap, which never claims that review; the first's next activation applies it",
  { timeout: 30_000 },
  async () => {
    const dirA = repo();
    const { first, second } = await twoLocations(dirA, repo());

    const { content } = await first.call("directorate_seal", {
      target: { kind: "local" },
    });

    const seal = SealIdSchema.make(sealOf(content));
    const lead = first.S("lead");

    // The first Location's activation goes (its drain released the review), owing an event for that review.
    await runPromise(Scope.close(first.scope, Exit.void));

    const owed = hostEvent("session.execution.succeeded", lead);
    await runPromise(oweEvent(keyOf(dirA), owed));

    // The second Location's tap hears an event of its own.
    await second.bus.emit({
      data: { sessionID: second.S("lead") },
      type: "session.idle",
    });
    await settled();

    const holder = await runPromise(
      useProcessClaims((claims) => claims.holderOf(reviewClaim(seal))).pipe(
        Effect.provide(writerCapabilities)
      )
    );

    assert.equal(
      holder,
      undefined,
      "the second Location's tap never claimed the first's review"
    );

    // The first Location comes back: its tap applies the event it owes.
    const back = await reload(first);
    await back.call("directorate_ledger_list", { seal });
    await settled();

    assert.deepEqual(
      await runPromise(takeOwed(keyOf(dirA))),
      [],
      "the first Location's tap applied it again"
    );
  }
);

test(
  "two Locations: what a writer of the first left owed (a reconciliation, a ship's hand-over, a launch hint) is taken only by that aggregate's next writer, never by the second Location's boot, gap, or tap",
  { timeout: 30_000 },
  async () => {
    const dirA = repo();
    const { first, second } = await twoLocations(dirA, repo());

    const { content } = await first.call("directorate_seal", {
      target: { kind: "local" },
    });

    const seal = SealIdSchema.make(sealOf(content));
    const lead = first.S("lead");
    const call = `call-owed-${(unique += 1)}`;

    await runPromise(Scope.close(first.scope, Exit.void));

    await onClaims((claims) =>
      Effect.all(
        [
          claims.oweReconcile(reviewClaim(seal)),
          claims.leave(shipClaim(lead), "handed"),
          claims.hintLaunch(call, seal),
        ],
        { discard: true }
      )
    );

    // The second Location reloads (boot and gap), and its tap hears events of its own.
    const again = await reload(second);
    await again.call("directorate_ledger_list", { seal });
    await again.bus.emit({
      data: { sessionID: again.S("lead") },
      type: "session.idle",
    });
    await settled();

    assert.deepEqual(
      await onClaims((claims) =>
        Effect.all([
          claims.takeReconcile(reviewClaim(seal)),
          claims.takeLeft(shipClaim(lead)),
          claims.takeLaunchHint(call),
        ])
      ),
      [true, "handed", seal],
      "each entry is still the first Location's aggregate's"
    );
  }
);
