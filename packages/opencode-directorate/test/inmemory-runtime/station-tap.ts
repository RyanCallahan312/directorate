import { afterEach, test } from "bun:test";
// Station admission, subscription lifetime, live event delivery, and process-wide deduplication.
import assert from "node:assert/strict";

import { Location } from "@opencode/schema/location";
import { fromPartial } from "@total-typescript/shoehorn";
import { createEffectActor, setupEffect } from "@xstate/effect";
import {
  Context,
  Data,
  Deferred,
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
import { SecureRandom } from "effect/crypto";
import { TestClock } from "effect/testing";

import {
  bindingClaim,
  ClaimKeySchema,
  WriterClaims,
} from "../../src/platform/claims.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { ActivationAdmission } from "../../src/platform/host.ts";
import {
  hostLocationKey,
  HostLocationKeySchema,
} from "../../src/platform/host/records.ts";
import { KeyedActorFamily, Mailroom } from "../../src/platform/mailroom.ts";
import { RequestIdSchema } from "../../src/platform/mailroom/reply-channel.ts";
import {
  Leased,
  Refused,
  Station,
  StationDuties,
  stationDuties,
} from "../../src/platform/station.ts";
import type { HostEvent } from "../../src/platform/station.ts";
import { heardTable } from "../../src/platform/station/heard.ts";
import { TAP_BACKOFF } from "../../src/platform/station/protocol.ts";
import { tapsTable } from "../../src/platform/station/taps.ts";
import { LeaseTokenSchema } from "../../src/records/lease/token.ts";
import type { LeaseToken } from "../../src/records/lease/token.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";
import { readersFor } from "../machine-protocol/family-readers.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";
import { checkpoints } from "../sync.ts";

afterEach(verifyLogs);

class StationFixtureFailure extends Data.TaggedError("StationFixtureFailure")<{
  readonly message: string;
}> {}

let unique = 0;

/** A host event: the fields the Station reads, and whatever the shares read. */
const hostEvent = (
  type: HostEvent["type"],
  data: Readonly<Record<string, string>> = {}
) =>
  // SAFETY: the Station reads only `type`, `id`, and the session ids in `data` of a host event; the fake duties read
  // nothing else.
  Object.assign(
    fromPartial<HostEvent>({
      id: `evt-${(unique += 1)}`,
    }),
    { data, type }
  );

/** A routable host event with no `id` property. */
const idlessHostEvent = (
  type: HostEvent["type"],
  data: Readonly<Record<string, string>> = {}
) =>
  // SAFETY: the Station reads only `type`, `id`, and the session ids in `data` of a host event; ID-less events omit `id`.
  Object.assign(fromPartial<HostEvent>({}), { data, type });

/** Lets every fiber the last step woke run as far as it can. */
const flush = Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));

/** What a test's duties do, and what they saw. */
const makeWorld = Effect.gen(function* makeWorld() {
  const host = yield* PubSub.unbounded<HostEvent>();
  const applied = yield* Ref.make(Array.of<string>());
  const subscriptions = yield* Ref.make(0);

  return { applied, host, subscriptions };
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
    readonly acquire?: Effect.Effect<Leased | Refused, Error, Scope.Scope>;
    readonly boot?: Effect.Effect<void, Error>;
    readonly apply?: (event: HostEvent) => Effect.Effect<void, Error>;
    readonly lost?: (token: LeaseToken) => Effect.Effect<void>;
  } = {}
) =>
  stationDuties(
    parts.acquire ??
      Effect.succeed(Leased.make({ token: LeaseTokenSchema.make("granted") })),
    parts.lost ?? (() => Effect.never),
    parts.boot ?? Effect.void,
    Stream.unwrap(
      PubSub.subscribe(world.host).pipe(
        Effect.tap(() => Ref.update(world.subscriptions, (n) => n + 1)),
        Effect.map(Stream.fromSubscription)
      )
    ),
    parts.apply ?? ((event) => record(world.applied, event)),
    Effect.succeedNone
  );

/** One activation of Location `location`: its Mailroom, its Station started with `given`, and its Gate. */
const activate = Effect.fnUntraced(function* activation(
  location: string,
  given: ReturnType<typeof duties>
) {
  const scope = yield* Scope.make();

  const services = yield* Layer.buildWithScope(
    Station.layerAt(location).pipe(
      Layer.provideMerge(Mailroom.services),
      Layer.provideMerge(writerCapabilities),
      Layer.provide(SecureRandom.layerWebCrypto)
    ),
    scope
  );

  yield* Context.get(services, Station).start.pipe(
    Effect.provideService(StationDuties, given),
    Scope.provide(scope)
  );

  return {
    close: Scope.close(scope, Exit.void),
    family: Context.get(services, KeyedActorFamily),
    gate: Context.get(services, ActivationAdmission),
    mailroom: Context.get(services, Mailroom),
  };
});

const scenario = async <A, E>(
  body: (world: World) => Effect.Effect<A, E, Scope.Scope>
) =>
  await runPromise(
    makeWorld.pipe(
      Effect.flatMap(body),
      Effect.scoped,
      Effect.provide(TestClock.layer())
    )
  );

/** Waits for the expected number of host subscriptions. */
const subscriptionsReach = (world: World, n: number) =>
  flush.pipe(
    Effect.andThen(Ref.get(world.subscriptions)),
    Effect.repeat({ until: (count) => count >= n })
  );

for (const first of ["host", "Mailroom"] as const) {
  test(`Station unregisters its tap in order when ${first} closes first`, async () => {
    await scenario((world) =>
      Effect.gen(function* closeInOrder() {
        const root = yield* Effect.scope;
        const mailbox = yield* Scope.fork(root, "sequential");
        const layer = yield* Scope.fork(root, "sequential");
        const host = yield* Scope.fork(root, "sequential");

        const services = yield* Layer.buildWithScope(
          Mailroom.services.pipe(
            Layer.provideMerge(writerCapabilities),
            Layer.provide(SecureRandom.layerWebCrypto)
          ),
          mailbox
        );

        const mailroom = Context.get(services, Mailroom);
        const location = HostLocationKeySchema.make(`close-first-${first}`);
        const order = yield* Ref.make<string[]>([]);

        const note = (step: string) =>
          Ref.update(order, (steps) => [...steps, step]);

        const base = duties(world, {
          acquire: Effect.addFinalizer(() => note("lease released")).pipe(
            Effect.as(Leased.make({ token: LeaseTokenSchema.make("granted") }))
          ),
          boot: note("host duties"),
        });

        const supplied = {
          ...base,
          subscribe: base.subscribe.pipe(
            Stream.ensuring(
              mailroom.taking.pipe(
                Effect.flatMap((taking) =>
                  note(`tap stopped: taking=${taking}`)
                )
              )
            )
          ),
        };

        const station = Context.get(
          yield* Layer.buildWithScope(
            Station.layerAt(location).pipe(
              Layer.provide(
                Layer.succeed(StationDuties, {
                  ...supplied,
                  boot: first === "host" ? supplied.boot : note("layer duties"),
                })
              )
            ),
            layer
          ).pipe(Effect.provideContext(services)),
          Station
        );

        const tapRegistered = () => tapsTable().has(location);

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* earlierRegistration() {
            assert.equal(
              tapRegistered(),
              false,
              "Station unregisters the tap before the earlier host finalizer"
            );

            const serving = yield* station.serving;
            const taking = yield* mailroom.taking;
            yield* note(`host finalizer: serving=${serving}, taking=${taking}`);
          })
        ).pipe(Scope.provide(host));

        yield* station.start.pipe(
          Effect.provideService(StationDuties, supplied),
          Scope.provide(host)
        );
        yield* station.admit;
        yield* subscriptionsReach(world, 1);
        assert.equal(tapRegistered(), true);
        assert.equal(yield* station.serving, true);

        if (first === "host") {
          yield* Scope.close(host, Exit.void);
          yield* Scope.close(mailbox, Exit.void);
        } else {
          yield* Scope.close(mailbox, Exit.void);
          assert.equal(
            tapRegistered(),
            false,
            "Mailroom beforeClose unregisters the tap"
          );
          yield* Scope.close(host, Exit.void);
        }

        assert.equal(yield* station.serving, true);

        yield* Scope.close(layer, Exit.void);
        assert.equal(yield* station.serving, false);
        assert.deepEqual(
          yield* Ref.get(order),
          first === "host"
            ? [
                "host duties",
                "host finalizer: serving=true, taking=true",
                "lease released",
                "tap stopped: taking=false",
              ]
            : [
                "host duties",
                "lease released",
                "host finalizer: serving=true, taking=false",
                "tap stopped: taking=false",
              ]
        );
      })
    );
  });
}

test("the live heard ring records only ID-bearing events that reach deduplication", async () => {
  await scenario((world) =>
    Effect.gen(function* lazyHearing() {
      const a = yield* activate("lazy-live-ring", duties(world));
      yield* subscriptionsReach(world, 1);
      assert.equal(heardTable().size, 0, "opening the tap records no IDs");

      yield* PubSub.publish(
        world.host,
        Object.assign(hostEvent("session.idle"), { id: null })
      );
      yield* flush;
      assert.deepEqual(yield* Ref.get(world.applied), [""]);
      assert.equal(
        heardTable().size,
        0,
        "an event without an ID is not recorded"
      );

      const event = hostEvent("session.idle");
      yield* PubSub.publish(world.host, event);
      yield* flush;
      assert.equal(heardTable().has(event.id), true);
      yield* a.close;
      assert.equal(heardTable().has(event.id), true);
    })
  );
});

test("the live heard ring keeps 512 distinct event IDs and does not refresh a duplicate", async () => {
  await scenario((world) =>
    Effect.gen(function* heardFifo() {
      const first = hostEvent("session.idle");
      const duplicate = { ...first };
      const afterEviction = { ...first };

      const intervening = Array.from({ length: 512 }, () =>
        hostEvent("session.idle")
      );

      const last = hostEvent("session.idle");
      const reachedLast = yield* Deferred.make<true>();
      const visits = new Array<HostEvent>();

      const given = duties(world, {
        apply: (event) =>
          event === last
            ? Deferred.succeed(reachedLast, true).pipe(Effect.asVoid)
            : Effect.sync(() => {
                visits.push(event);
              }),
      });

      const a = yield* activate("heard-history", {
        ...given,
        subscribe: Stream.fromIterable([
          first,
          ...intervening.slice(0, 511),
          duplicate,
          ...intervening.slice(511),
          afterEviction,
          last,
        ]).pipe(Stream.concat(Stream.never)),
      });

      yield* Deferred.await(reachedLast);
      assert.equal(
        visits.includes(first),
        true,
        "the first original event arrives by identity"
      );
      assert.equal(
        visits.includes(duplicate),
        false,
        "the oldest still exists at 512"
      );
      assert.equal(
        visits.includes(afterEviction),
        true,
        "the duplicate did not refresh its place"
      );
      yield* a.close;
    })
  );
});

test("native taps keep first-registration order on a same-Location reopen and remove only the stopped activation", async () => {
  await scenario((world) =>
    Effect.gen(function* tapOrder() {
      const location = HostLocationKeySchema.make("native-tap-order");
      const end = yield* Deferred.make<true>();
      let opens = 0;

      const first = yield* activate(location, {
        ...duties(world),
        subscribe: Stream.suspend(() => {
          opens += 1;

          return opens === 1
            ? Stream.fromEffect(Deferred.await(end)).pipe(Stream.drain)
            : Stream.never;
        }),
      });

      yield* flush;
      const second = yield* activate(location, duties(world));
      yield* subscriptionsReach(world, 1);

      const locations = tapsTable();
      const expected = [first.mailroom.epoch, second.mailroom.epoch];
      assert.deepEqual(locations.get(location), expected);

      yield* Deferred.succeed(end, true);
      yield* flush;
      yield* TestClock.adjust(TAP_BACKOFF);
      yield* flush;
      assert.equal(opens, 2);
      assert.deepEqual(
        locations.get(location),
        expected,
        "the older tap is not moved to newest"
      );
      yield* first.close;
      assert.deepEqual(locations.get(location), [second.mailroom.epoch]);
      yield* second.close;
      assert.equal(locations.has(location), false);
    })
  );
});

test("standby distinguishes the peer server from local lease failure and serves no hooks", async () => {
  await scenario((world) =>
    Effect.gen(function* standbyRefusals() {
      const peer = yield* activate("addressed-peer", {
        ...duties(world),
        acquire: Effect.succeed(Refused.make({ host: "peer-host", pid: 1729 })),
      });

      const unavailable = yield* activate(
        "unavailable-lease",
        duties(world, {
          acquire: Effect.fail(
            new StationFixtureFailure({
              message: "fixture disk is unavailable",
            })
          ),
        })
      );

      const elsewhere = yield* Effect.flip(peer.gate.admit());
      assert.match(
        elsewhere.message,
        /process 1729 on peer-host; this server stays on standby/u
      );
      const failure = yield* Effect.flip(unavailable.gate.admit());
      assert.match(
        failure.message,
        /cannot take its server lease.*fixture disk is unavailable.*stays on standby/su
      );
      assert.equal(yield* peer.gate.serving(), false);
      assert.equal(yield* unavailable.gate.serving(), false);
      assert.equal(yield* Ref.get(world.subscriptions), 0);
      yield* peer.close;
      yield* unavailable.close;
    })
  );
});

test("the Station layer binds hook and tool gates to one live actor, then both stop serving on close", async () => {
  await scenario((world) =>
    Effect.gen(function* gatedLifetime() {
      const boot = yield* Deferred.make<true>();
      const booting = yield* Deferred.make<true>();

      const a = yield* activate(
        "one-gate",
        duties(world, {
          boot: Deferred.succeed(booting, true).pipe(
            Effect.andThen(Deferred.await(boot)),
            Effect.asVoid
          ),
        })
      );

      yield* Deferred.await(booting);

      const admission = yield* Effect.forkChild(a.gate.admit(), {
        startImmediately: true,
      });

      assert.equal(
        yield* a.gate.serving(),
        true,
        "the live lease suffices for hooks"
      );
      assert.equal(
        admission.pollUnsafe(),
        undefined,
        "tools still wait for boot"
      );
      yield* Deferred.succeed(boot, true);
      yield* Fiber.join(admission);
      yield* a.close;
      assert.equal(yield* a.gate.serving(), false);
      const closed = yield* Effect.flip(a.gate.admit());
      assert.match(closed.message, /takes no commands/u);
    })
  );
});

test("the process fence refuses Mailroom admission and a new claim before Station closes", async () => {
  await scenario((world) =>
    Effect.gen(function* fenceBeforeClose() {
      const a = yield* activate("native-fence-admission", duties(world));
      yield* a.gate.admit();
      assert.equal(yield* a.mailroom.taking, true);

      yield* useProcessClaims((claims) =>
        Effect.gen(function* denyFence() {
          yield* claims.fence(a.mailroom.epoch);
          assert.equal(yield* claims.isFenced(a.mailroom.epoch), true);
          assert.equal(
            yield* a.mailroom.taking,
            false,
            "the still-open Mailroom checks the process fence"
          );

          const key = bindingClaim(
            SessionIdSchema.make("ses_new-writer-on-closed-activation")
          );

          yield* WriterClaims.use((writers) =>
            writers.claim(key, a.mailroom.epoch)
          );
          assert.equal(
            yield* claims.holderOf(key),
            undefined,
            "a fenced activation does not acquire authority"
          );
        })
      ).pipe(Effect.provide(writerCapabilities));

      yield* a.close;
    })
  );
});

test("losing a lease with no successor produces the lost-lease standby reason", async () => {
  expectWarnings(/this server lost its lease: every writer stops/u);

  await scenario((world) =>
    Effect.gen(function* lostWithoutSuccessor() {
      const loss = yield* Deferred.make<true>();
      const watchStarted = yield* Deferred.make<string>();
      const token = LeaseTokenSchema.make("lease:以前");

      const a = yield* activate(
        "lost-without-successor",
        duties(world, {
          acquire: Effect.succeed(Leased.make({ token })),
          lost: (watched) =>
            Deferred.succeed(watchStarted, watched).pipe(
              Effect.andThen(Deferred.await(loss)),
              Effect.asVoid
            ),
        })
      );

      yield* a.gate.admit();
      assert.equal(
        yield* Deferred.await(watchStarted),
        token,
        "the watch gets the actual grant token"
      );
      yield* Deferred.succeed(loss, true);
      yield* flush;
      const refused = yield* Effect.flip(a.gate.admit());
      assert.match(
        refused.message,
        /cannot take its server lease \(this server lost its lease\)/u
      );
      assert.equal(yield* a.gate.serving(), false);
      yield* a.close;
    })
  );
});

test("a named shutdown addresses the whole Location and neither foreign nor local shutdown reaches the event handler", async () => {
  await scenario((world) =>
    Effect.gen(function* addressedShutdown() {
      const location = Schema.decodeUnknownEffect(Location.Ref);
      const here = yield* location({ directory: "/w1b/shutdown" });

      const foreign = yield* location({
        directory: here.directory,
        workspaceID: "wrk_station-foreign",
      });

      const live = hostEvent("session.idle");
      const a = yield* activate(hostLocationKey(here), duties(world));

      yield* subscriptionsReach(world, 1);
      yield* PubSub.publish(
        world.host,
        Object.assign(hostEvent("location.shutdown"), { location: foreign })
      );
      yield* PubSub.publish(world.host, live);
      yield* flush;
      assert.deepEqual(yield* Ref.get(world.applied), [idOf(live)]);

      yield* PubSub.publish(
        world.host,
        Object.assign(hostEvent("location.shutdown"), { location: here })
      );
      yield* flush;
      assert.equal(yield* a.mailroom.opened, false);
      assert.deepEqual(yield* Ref.get(world.applied), [idOf(live)]);
      yield* a.close;
    })
  );
});

test("a handler that exceeds the event deadline is interrupted and the next event is delivered", async () => {
  expectWarnings(/could not handle session\.idle event[\s\S]*TimeoutError/u);

  await scenario((world) =>
    Effect.gen(function* eventDeadline() {
      const stuck = hostEvent("session.idle");
      const next = hostEvent("session.idle");
      const entered = yield* Deferred.make<true>();
      const interrupted = yield* Deferred.make<true>();
      const delivered = yield* Deferred.make<HostEvent>();

      const a = yield* activate(
        "event-deadline",
        duties(world, {
          apply: (event) =>
            event === stuck
              ? Deferred.succeed(entered, true).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, true))
                )
              : Deferred.succeed(delivered, event).pipe(Effect.asVoid),
        })
      );

      yield* subscriptionsReach(world, 1);
      yield* PubSub.publish(world.host, stuck);
      yield* Deferred.await(entered);
      yield* PubSub.publish(world.host, next);
      yield* TestClock.adjust("29999 millis");
      assert.equal(yield* Deferred.isDone(interrupted), false);
      assert.equal(yield* Deferred.isDone(delivered), false);

      yield* TestClock.adjust("1 millis");
      assert.equal(yield* Deferred.await(interrupted), true);
      assert.equal(yield* Deferred.await(delivered), next);
      yield* a.close;
    })
  );
});

test("an activation a newer one superseded on its Location handles none of its events; an event two activations hear is handled once", async () => {
  await scenario((world) =>
    Effect.gen(function* overlap() {
      const sync = yield* checkpoints;

      for (const retireFirst of ["old", "newer"] as const) {
        const location = `loc-overlap-${(unique += 1)}`;

        const together = yield* sync.checkpoint(
          `${retireFirst}: overlap event applied`
        );

        const alone = yield* sync.checkpoint(
          `${retireFirst}: survivor event applied`
        );

        const applied: { event: HostEvent; tap: string }[] = [];
        const event = hostEvent("session.idle", { sessionID: "ses_both" });
        const later = hostEvent("session.idle", { sessionID: "ses_later" });

        const tap = (name: string) =>
          duties(world, {
            apply: (heard) =>
              Effect.sync(() => {
                applied.push({ event: heard, tap: name });

                if (heard === event) {
                  together.reachUnsafe(true);
                }

                if (heard === later) {
                  alone.reachUnsafe(true);
                }
              }),
          });

        const before = yield* Ref.get(world.subscriptions);
        const old = yield* activate(location, tap("old"));
        yield* subscriptionsReach(world, before + 1);
        const newer = yield* activate(location, tap("newer"));
        yield* subscriptionsReach(world, before + 2);

        yield* PubSub.publish(world.host, event);
        yield* together.awaitBounded();

        const [first, survivor] =
          retireFirst === "old" ? [old, newer] : [newer, old];

        yield* first.close;

        yield* PubSub.publish(world.host, later);
        yield* alone.awaitBounded();
        yield* survivor.close;

        assert.deepEqual(
          applied,
          [
            { event, tap: "newer" },
            { event: later, tap: retireFirst === "old" ? "newer" : "old" },
          ],
          `only the newest active tap applies each event when ${retireFirst} retires first`
        );
      }
    })
  );
});

test("an event two Locations both hear is applied only once", async () => {
  await scenario((world) =>
    Effect.gen(function* twoLocations() {
      const a = yield* activate(`loc-a-${(unique += 1)}`, duties(world));
      const b = yield* activate(`loc-b-${(unique += 1)}`, duties(world));
      yield* subscriptionsReach(world, 2);

      const event = hostEvent("session.idle", { sessionID: "ses_shared" });
      yield* PubSub.publish(world.host, event);
      yield* flush;

      assert.deepEqual(
        yield* Ref.get(world.applied),
        [idOf(event)],
        "the second Location's tap never handled the event the first heard"
      );
      yield* a.close;
      yield* b.close;
    })
  );
});

test("routable events without IDs both reach applyEvent without sharing a dedup slot, while a valid-ID replay is deduplicated", async () => {
  await scenario((world) =>
    Effect.gen(function* idlessEvents() {
      const sync = yield* checkpoints;
      const done = yield* sync.checkpoint("sentinel-applied");
      const seen = Array.of<HostEvent>();

      const firstIdless = idlessHostEvent("session.idle", {
        sessionID: "ses_idless_1",
      });

      const secondIdless = idlessHostEvent("session.idle", {
        sessionID: "ses_idless_2",
      });

      const identified = hostEvent("session.idle", {
        sessionID: "ses_identified",
      });

      const replay = { ...identified };

      const sentinel = hostEvent("session.idle", {
        sessionID: "ses_idless_sentinel",
      });

      const bothIdlessApplied = yield* sync.checkpoint("both-idless");
      let heardSizeAfterIdless: number | undefined;
      let heardEmptyKeyAfterIdless: boolean | undefined;

      const a = yield* activate(
        `loc-idless-${(unique += 1)}`,
        duties(world, {
          apply: (event) =>
            Effect.sync(() => {
              seen.push(event);

              if (event === secondIdless) {
                heardSizeAfterIdless = heardTable().size;
                heardEmptyKeyAfterIdless = heardTable().has("");
                bothIdlessApplied.reachUnsafe(true);
              }

              if (event === sentinel) {
                done.reachUnsafe(true);
              }
            }),
        })
      );

      yield* subscriptionsReach(world, 1);

      const heardBefore = heardTable().size;

      yield* PubSub.publish(world.host, firstIdless);
      yield* PubSub.publish(world.host, secondIdless);
      yield* PubSub.publish(world.host, identified);
      yield* PubSub.publish(world.host, replay);
      yield* PubSub.publish(world.host, sentinel);

      yield* sync.watchdog("sentinel-applied", done.await);

      assert.equal(
        seen.includes(firstIdless),
        true,
        "the first ID-less event reached applyEvent"
      );
      assert.equal(
        seen.includes(secondIdless),
        true,
        "a second ID-less event is not deduplicated against the first"
      );
      assert.equal(
        bothIdlessApplied.isReachedUnsafe(),
        true,
        "both ID-less events were delivered before the sentinel"
      );
      assert.equal(
        heardSizeAfterIdless,
        heardBefore,
        "ID-less events do not allocate a dedup slot in the heard ring"
      );
      assert.equal(
        heardEmptyKeyAfterIdless,
        false,
        "ID-less events do not record a shared missing-ID key"
      );
      assert.equal(
        seen.includes(identified),
        true,
        "the valid-ID event reached applyEvent"
      );
      assert.equal(
        seen.includes(replay),
        false,
        "a replayed valid-ID event is deduplicated"
      );
      assert.deepEqual(seen, [firstIdless, secondIdless, identified, sentinel]);
      assert.equal(heardTable().has(identified.id), true);

      yield* a.close;
    })
  );
});

test("the Gate waits with deadlines: a tool is refused as still starting after 120 seconds, a hook is inert after 10", async () => {
  await scenario((world) =>
    Effect.gen(function* deadlines() {
      const a = yield* activate(
        `loc-wedged-${(unique += 1)}`,
        duties(world, {
          acquire: Effect.never.pipe(
            Effect.as(Leased.make({ token: LeaseTokenSchema.make("never") }))
          ),
        })
      );

      const tool = yield* Effect.forkChild(Effect.flip(a.gate.admit()));
      const hook = yield* Effect.forkChild(a.gate.serving());
      yield* flush;

      yield* TestClock.adjust("10 seconds");
      yield* flush;
      assert.notEqual(
        hook.pollUnsafe(),
        undefined,
        "the hook stopped waiting at its 10-second deadline"
      );
      assert.equal(yield* Fiber.join(hook), false, "the hook stays inert");
      assert.equal(tool.pollUnsafe(), undefined, "the tool still waits");

      yield* TestClock.adjust("110 seconds");
      yield* flush;
      assert.notEqual(
        tool.pollUnsafe(),
        undefined,
        "the tool stopped waiting at its 120-second deadline"
      );

      const refused = yield* Fiber.join(tool);

      assert.match(refused.message, /still starting/u);
      yield* a.close;
    })
  );
});

test("a boot scan that fails is not ready: tools are refused, naming it, and the scan runs again 15 seconds later", async () => {
  expectWarnings(/the boot scan failed; it runs again in 15 seconds/u);

  await scenario((world) =>
    Effect.gen(function* bootRetry() {
      const runs = yield* Ref.make(0);

      const a = yield* activate(
        `loc-boot-${(unique += 1)}`,
        duties(world, {
          boot: Ref.updateAndGet(runs, (n) => n + 1).pipe(
            Effect.flatMap((n) =>
              n === 1
                ? Effect.fail(
                    new StationFixtureFailure({
                      message: "the state root is unreadable",
                    })
                  )
                : Effect.void
            )
          ),
        })
      );

      yield* flush;

      const refused = yield* Effect.flip(a.gate.admit());

      assert.match(refused.message, /could not finish checking saved reviews/u);

      yield* TestClock.adjust("14 seconds");
      yield* flush;
      assert.equal(yield* Ref.get(runs), 1, "there is no early retry");
      assert.deepEqual(
        (yield* Effect.flip(a.gate.admit())).message,
        refused.message
      );
      yield* TestClock.adjust("1 second");
      yield* flush;
      yield* a.gate.admit();
      assert.equal(yield* Ref.get(runs), 2);
      yield* a.close;
    })
  );
});

test("a deleted session's parent hint is removed", async () => {
  await scenario((world) =>
    Effect.gen(function* parentHint() {
      const child = SessionIdSchema.make(`ses_child-${(unique += 1)}`);
      const parent = SessionIdSchema.make(`ses_parent-${(unique += 1)}`);
      const a = yield* activate(`loc-hint-${(unique += 1)}`, duties(world));
      yield* subscriptionsReach(world, 1);

      const hint = useProcessClaims((claims) => claims.parentHint(child)).pipe(
        Effect.provide(writerCapabilities)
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
  );
});

/** A writer that does nothing, which a test's Office keeps live; it takes no command. */
const still = setupEffect({
  schemas: {
    context: Schema.Struct({ accepted: Schema.UndefinedOr(RequestIdSchema) }),
    events: { cancel: Schema.Struct({ requestId: RequestIdSchema }) },
  },
}).createMachine({
  context: { accepted: undefined },
  initial: "idle",
  states: { idle: { on: { cancel: {} } } },
});

/**
 * An Office of `still` writers on `mailroom`, each of whose stops waits for `landed` (as a ship's waits for a storage
 * write still on its way); `up` brings key `key`'s writer up.
 */
const officeOf = (
  family: KeyedActorFamily["Service"],
  landed: Effect.Effect<void>
) =>
  family
    .register({
      ...readersFor<typeof still>(
        (snapshot) => snapshot.context.accepted,
        () => false
      ),
      cancel: (requestId) => ({ requestId, type: "cancel" as const }),
      claim: (key: string) => ClaimKeySchema.make(`binding:${key}`),
      hydrate: () =>
        Effect.addFinalizer(() => landed).pipe(
          Effect.andThen(createEffectActor(still))
        ),
    })
    .pipe(
      Effect.map((office) => ({
        office,
        up: (key: string) =>
          office.observe(key).pipe(Stream.take(1), Stream.runDrain),
      }))
    );

test("a lease taken again while the last stand-down still drains boots only once the activation takes commands again, and a boot it refused is retried", async () => {
  expectWarnings(
    /this server lost its lease/u,
    /standing down took longer than 30 seconds/u
  );

  await scenario((world) =>
    Effect.gen(function* releaseWhileDraining() {
      const lose = yield* Deferred.make<true>();
      const landed = yield* Deferred.make<true>();
      const grants = yield* Ref.make(0);
      /** Whether the activation took commands each time the boot ran. */
      const boots = yield* Ref.make(Array.of<boolean>());
      const mailroomOf = yield* Deferred.make<Mailroom["Service"]>();

      const a = yield* activate(
        `loc-release-${(unique += 1)}`,
        duties(world, {
          acquire: Ref.updateAndGet(grants, (n) => n + 1).pipe(
            Effect.map((n) =>
              Leased.make({ token: LeaseTokenSchema.make(`grant-${n}`) })
            )
          ),
          boot: Deferred.await(mailroomOf).pipe(
            Effect.flatMap((mailroom) => mailroom.taking),
            Effect.flatMap((taking) =>
              Ref.update(boots, (seen) => [...seen, taking])
            )
          ),
          lost: (token) =>
            token === "grant-1" ? Deferred.await(lose) : Effect.never,
        })
      );

      yield* Deferred.succeed(mailroomOf, a.mailroom);
      yield* flush;
      yield* a.gate.admit();
      assert.deepEqual(yield* Ref.get(boots), [true]);

      // A writer whose stop waits for a write still on its way.
      const { up } = yield* officeOf(a.family, Deferred.await(landed));
      yield* up("ses_relet");

      // The lease is lost: the writer cannot stop yet, and the Station stops waiting for it after 30 seconds.
      yield* Deferred.succeed(lose, true);
      yield* flush;
      yield* TestClock.adjust("30 seconds");
      yield* flush;

      // 15 seconds on, the lease is taken again while the stand-down still drains.
      yield* TestClock.adjust("15 seconds");
      yield* flush;
      assert.equal(yield* Ref.get(grants), 2, "the lease was taken again");
      assert.equal(yield* a.mailroom.taking, false, "still standing down");
      assert.deepEqual(
        yield* Ref.get(boots),
        [true],
        "no boot ran while the activation refused its writers"
      );

      // The write lands: the stand-down ends, the activation opens, and only then does the boot run, and succeed.
      yield* Deferred.succeed(landed, true);
      yield* flush;
      yield* a.gate.admit();
      assert.equal(yield* a.mailroom.taking, true);
      assert.deepEqual(yield* Ref.get(boots), [true, true]);
      yield* a.close;
    })
  );
});

test("a boot waiting for a stand-down that never finishes gives up after 30 seconds: tools are refused as not ready, and the scan runs again 15 seconds later, once the activation takes commands", async () => {
  expectWarnings(
    /this server lost its lease/u,
    /standing down took longer than 30 seconds/u,
    /the boot scan failed; it runs again in 15 seconds[\s\S]*still draining after 30s/u
  );

  await scenario((world) =>
    Effect.gen(function* boundedBoot() {
      const lose = yield* Deferred.make<true>();
      const landed = yield* Deferred.make<true>();
      const grants = yield* Ref.make(0);
      const boots = yield* Ref.make(0);

      const a = yield* activate(
        `loc-boot-bound-${(unique += 1)}`,
        duties(world, {
          acquire: Ref.updateAndGet(grants, (n) => n + 1).pipe(
            Effect.map((n) =>
              Leased.make({ token: LeaseTokenSchema.make(`grant-${n}`) })
            )
          ),
          boot: Ref.update(boots, (n) => n + 1),
          lost: (token) =>
            token === "grant-1" ? Deferred.await(lose) : Effect.never,
        })
      );

      yield* flush;
      yield* a.gate.admit();

      // A writer whose stop waits for a write that does not land; the lease is lost, then taken again 45 seconds on.
      const { up } = yield* officeOf(a.family, Deferred.await(landed));
      yield* up("ses_wedged-stop");
      yield* Deferred.succeed(lose, true);
      yield* flush;
      yield* TestClock.adjust("30 seconds");
      yield* flush;
      yield* TestClock.adjust("15 seconds");
      yield* flush;
      assert.equal(yield* Ref.get(grants), 2, "the lease was taken again");

      // The boot waits for the stand-down 30 seconds, and no longer: then tools are refused, naming why.
      yield* TestClock.adjust("29 seconds");
      yield* flush;

      const waiting = yield* Effect.forkChild(Effect.flip(a.gate.admit()));
      yield* flush;
      assert.equal(
        waiting.pollUnsafe(),
        undefined,
        "at 29 seconds the boot still waits"
      );

      yield* TestClock.adjust("1 second");
      yield* flush;
      assert.notEqual(
        waiting.pollUnsafe(),
        undefined,
        "at 30 seconds the boot gave up waiting for the stand-down"
      );

      const refused = yield* Fiber.join(waiting);

      assert.match(
        refused.message,
        /could not finish checking saved reviews/u,
        "at 30 seconds the boot gave up, and tools are refused as not ready"
      );
      assert.equal(yield* Ref.get(boots), 1, "no boot ran meanwhile");

      // The write lands; the scan runs again 15 seconds after it failed, and the activation is ready.
      yield* Deferred.succeed(landed, true);
      yield* flush;
      yield* TestClock.adjust("15 seconds");
      yield* flush;
      yield* a.gate.admit();
      assert.equal(yield* Ref.get(boots), 2);
      yield* a.close;
    })
  );
});
