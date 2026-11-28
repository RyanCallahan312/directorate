// The Station over duties a test drives: the tap subscribes before it reconciles the gap, a share that fails or runs past
// its deadline marks what it touched to reconcile and never holds the next event, an activation a newer one superseded
// on its Location stops handling events, an event two activations hear is handled once (both shares), the Gate waits
// with deadlines, a failed boot scan is refused and run again, and a deleted session's parent hint goes.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  PubSub,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";

import { Claims } from "../src/platform/claims.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { Mailroom } from "../src/platform/mailroom.ts";
import {
  Leased,
  SHARE_DEADLINE,
  Station,
  StationDuties,
  stationDuties,
} from "../src/platform/station.ts";
import type { HostEvent } from "../src/platform/station.ts";
import { Gate } from "../src/platform/tool.ts";
import { expectWarnings, runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

let unique = 0;

/** A host event: the fields the Station reads, and whatever the shares read. */
const hostEvent = (type: string, data: Readonly<Record<string, string>> = {}) =>
  // SAFETY: the Station reads only `type`, `id`, and the session ids in `data` of a host event; the fake duties read
  // nothing else.
  Object.assign(Object.create(null) as HostEvent, {
    data,
    id: `evt-${(unique += 1)}`,
    type,
  });

/** Lets every fiber the last step woke run as far as it can. */
const flush = Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));

/** What a test's duties do, and what they saw. */
const makeWorld = Effect.gen(function* makeWorld() {
  const host = yield* PubSub.unbounded<HostEvent>();
  const heard = yield* Ref.make(Array.of<string>());
  const applied = yield* Ref.make(Array.of<string>());
  const missed = yield* Ref.make(Array.of<string>());
  const gaps = yield* Ref.make(0);

  return { applied, gaps, heard, host, missed };
});

type World = Effect.Success<typeof makeWorld>;

const decodeId = Schema.decodeUnknownOption(
  Schema.Struct({ id: Schema.String })
);

const idOf = (event: HostEvent) =>
  Option.match(decodeId(event), {
    onNone: () => "",
    onSome: ({ id }) => id,
  });

const record = (into: Ref.Ref<string[]>, event: HostEvent) =>
  Ref.update(into, (seen) => [...seen, idOf(event)]);

/**
 * Duties over `world`: the lease is granted at once, the host's stream subscribes on its first pull (as OpenCode's
 * does), and each part may be replaced.
 */
const duties = (
  world: World,
  parts: {
    readonly acquire?: Effect.Effect<Leased, never, Scope.Scope>;
    readonly boot?: Effect.Effect<void, unknown>;
    readonly gap?: (resubscribed: boolean) => Effect.Effect<void>;
    readonly hear?: (event: HostEvent) => Effect.Effect<void, unknown>;
  } = {}
) =>
  stationDuties(
    parts.acquire ?? Effect.succeed(Leased.make({ token: "granted" })),
    () => Effect.never,
    parts.boot ?? Effect.void,
    (resubscribed) =>
      Ref.update(world.gaps, (n) => n + 1).pipe(
        Effect.andThen(parts.gap?.(resubscribed) ?? Effect.void)
      ),
    Stream.unwrap(
      Effect.map(PubSub.subscribe(world.host), Stream.fromSubscription)
    ),
    parts.hear ?? ((event) => record(world.heard, event)),
    (event) => record(world.applied, event),
    Effect.succeedNone,
    (share, event) =>
      Ref.update(world.missed, (seen) => [...seen, `${share}:${idOf(event)}`])
  );

/** One activation of Location `location`: its Mailroom, its Station started with `given`, and its Gate. */
const activate = (location: string, given: ReturnType<typeof duties>) =>
  Effect.gen(function* activation() {
    const scope = yield* Scope.make();

    const services = yield* Layer.buildWithScope(
      Station.layerAt(location).pipe(
        Layer.provideMerge(Mailroom.layer),
        Layer.provideMerge(Claims.layer)
      ),
      scope
    );

    yield* Context.get(services, Station).start.pipe(
      Effect.provideService(StationDuties, given),
      Scope.provide(scope)
    );

    return {
      close: Scope.close(scope, Exit.void),
      gate: Context.get(services, Gate),
      mailroom: Context.get(services, Mailroom),
    };
  });

const scenario = <A, E>(
  body: (world: World) => Effect.Effect<A, E, Scope.Scope>
) =>
  runPromise(
    makeWorld.pipe(
      Effect.flatMap(body),
      Effect.scoped,
      Effect.provide(TestClock.layer())
    )
  );

/** Waits (on the test's fibers) until the activation's gap ran `n` times. */
const gapsReach = (world: World, n: number) =>
  flush.pipe(
    Effect.andThen(Ref.get(world.gaps)),
    Effect.repeat({ until: (gaps) => gaps >= n })
  );

test("the tap subscribes before it reconciles the gap: an event the host sends meanwhile is heard", () =>
  scenario((world) =>
    Effect.gen(function* subscribeFirst() {
      const during = hostEvent("session.idle", { sessionID: "ses_gap" });

      const a = yield* activate(
        `loc-gap-${(unique += 1)}`,
        duties(world, {
          gap: () => PubSub.publish(world.host, during).pipe(Effect.asVoid),
        })
      );

      yield* gapsReach(world, 1);
      yield* flush;

      assert.deepEqual(yield* Ref.get(world.heard), [idOf(during)]);
      assert.deepEqual(yield* Ref.get(world.applied), [idOf(during)]);
      yield* a.close;
    })
  ));

test("a share that fails marks the event to reconcile, and the next event is still heard", () => {
  expectWarnings(/the ship loop's share of a session\.idle event failed/u);

  return scenario((world) =>
    Effect.gen(function* failedShare() {
      const bad = hostEvent("session.idle", { sessionID: "ses_bad" });
      const good = hostEvent("session.idle", { sessionID: "ses_good" });

      const a = yield* activate(
        `loc-fail-${(unique += 1)}`,
        duties(world, {
          hear: (event) =>
            idOf(event) === idOf(bad)
              ? Effect.fail("the ship loop could not take it")
              : record(world.heard, event),
        })
      );

      yield* gapsReach(world, 1);
      yield* PubSub.publish(world.host, bad);
      yield* PubSub.publish(world.host, good);
      yield* flush;

      assert.deepEqual(yield* Ref.get(world.missed), [`ship:${idOf(bad)}`]);
      assert.deepEqual(yield* Ref.get(world.heard), [idOf(good)]);
      assert.deepEqual(yield* Ref.get(world.applied), [idOf(bad), idOf(good)]);
      yield* a.close;
    })
  );
});

test("a share that runs past its deadline is cancelled and marked to reconcile; the tap moves on", () => {
  expectWarnings(
    /the ship loop's share of a session\.idle event failed or ran past/u
  );

  return scenario((world) =>
    Effect.gen(function* overrun() {
      const stuck = hostEvent("session.idle", { sessionID: "ses_stuck" });
      const next = hostEvent("session.idle", { sessionID: "ses_next" });

      const a = yield* activate(
        `loc-slow-${(unique += 1)}`,
        duties(world, {
          hear: (event) =>
            idOf(event) === idOf(stuck)
              ? Effect.never
              : record(world.heard, event),
        })
      );

      yield* gapsReach(world, 1);
      yield* PubSub.publish(world.host, stuck);
      yield* PubSub.publish(world.host, next);
      yield* flush;

      assert.deepEqual(yield* Ref.get(world.heard), [], "the tap is held");

      yield* TestClock.adjust(SHARE_DEADLINE);
      yield* flush;

      assert.deepEqual(yield* Ref.get(world.missed), [`ship:${idOf(stuck)}`]);
      assert.deepEqual(yield* Ref.get(world.heard), [idOf(next)]);
      yield* a.close;
    })
  );
});

test("an activation a newer one superseded on its Location handles none of its events; an event two activations hear is handled once", () =>
  scenario((world) =>
    Effect.gen(function* overlap() {
      const location = `loc-overlap-${(unique += 1)}`;
      const old = yield* activate(location, duties(world));
      yield* gapsReach(world, 1);

      const newer = yield* activate(location, duties(world));
      yield* gapsReach(world, 2);

      const event = hostEvent("session.idle", { sessionID: "ses_both" });
      yield* PubSub.publish(world.host, event);
      yield* flush;

      // Both heard it from the host; the newer one handled it, wholly and once.
      assert.deepEqual(yield* Ref.get(world.heard), [idOf(event)]);
      assert.deepEqual(yield* Ref.get(world.applied), [idOf(event)]);

      // Once the newer one closes, the older one hears its Location again.
      yield* newer.close;

      const later = hostEvent("session.idle", { sessionID: "ses_later" });
      yield* PubSub.publish(world.host, later);
      yield* flush;

      assert.deepEqual(yield* Ref.get(world.heard), [idOf(event), idOf(later)]);
      yield* old.close;
    })
  ));

test("an event two Locations both hear is handled by the first, both shares, never by the second", () =>
  scenario((world) =>
    Effect.gen(function* twoLocations() {
      const a = yield* activate(`loc-a-${(unique += 1)}`, duties(world));
      const b = yield* activate(`loc-b-${(unique += 1)}`, duties(world));
      yield* gapsReach(world, 2);

      const event = hostEvent("session.idle", { sessionID: "ses_shared" });
      yield* PubSub.publish(world.host, event);
      yield* flush;

      assert.deepEqual(yield* Ref.get(world.heard), [idOf(event)]);
      assert.deepEqual(yield* Ref.get(world.applied), [idOf(event)]);
      yield* a.close;
      yield* b.close;
    })
  ));

test("the Gate waits with deadlines: a tool is refused as still starting after 120 seconds, a hook is inert after 10", () =>
  scenario((world) =>
    Effect.gen(function* deadlines() {
      const a = yield* activate(
        `loc-wedged-${(unique += 1)}`,
        duties(world, {
          acquire: Effect.never.pipe(
            Effect.as(Leased.make({ token: "never" }))
          ),
        })
      );

      const tool = yield* Effect.forkChild(Effect.flip(a.gate.admit()));
      const hook = yield* Effect.forkChild(a.gate.serving());
      yield* flush;

      yield* TestClock.adjust("10 seconds");
      assert.equal(yield* Fiber.join(hook), false, "the hook stays inert");
      assert.equal(tool.pollUnsafe(), undefined, "the tool still waits");

      yield* TestClock.adjust("110 seconds");

      const refused = yield* Fiber.join(tool);

      assert.match(refused.message, /still starting/u);
      yield* a.close;
    })
  ));

test("a boot scan that fails is not ready: tools are refused, naming it, and the scan runs again 15 seconds later", () => {
  expectWarnings(/the boot scan failed; it runs again in 15 seconds/u);

  return scenario((world) =>
    Effect.gen(function* bootRetry() {
      const runs = yield* Ref.make(0);

      const a = yield* activate(
        `loc-boot-${(unique += 1)}`,
        duties(world, {
          boot: Ref.updateAndGet(runs, (n) => n + 1).pipe(
            Effect.flatMap((n) =>
              n === 1
                ? Effect.fail("the state root is unreadable")
                : Effect.void
            )
          ),
        })
      );

      yield* flush;

      const refused = yield* Effect.flip(a.gate.admit());

      assert.match(refused.message, /could not finish adopting/u);

      yield* TestClock.adjust("15 seconds");
      yield* flush;
      yield* a.gate.admit();
      assert.equal(yield* Ref.get(runs), 2);
      yield* a.close;
    })
  );
});

test("a deleted session's parent hint goes once both shares heard it", () =>
  scenario((world) =>
    Effect.gen(function* parentHint() {
      const child = SessionIdSchema.make(`ses_child-${(unique += 1)}`);
      const parent = SessionIdSchema.make(`ses_parent-${(unique += 1)}`);
      const a = yield* activate(`loc-hint-${(unique += 1)}`, duties(world));
      yield* gapsReach(world, 1);

      const hint = Claims.use((claims) => claims.parentHint(child)).pipe(
        Effect.provide(Claims.layer)
      );

      yield* PubSub.publish(
        world.host,
        hostEvent("session.created", { parentID: parent, sessionID: child })
      );
      yield* flush;
      assert.equal(yield* hint, parent);

      yield* PubSub.publish(
        world.host,
        hostEvent("session.deleted", { sessionID: child })
      );
      yield* flush;
      assert.equal(yield* hint, undefined);
      yield* a.close;
    })
  ));
