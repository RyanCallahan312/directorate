import { afterEach, test } from "bun:test";
// The Station over duties a test drives: the tap subscribes before it reconciles the gap, a share that fails or runs past
// its deadline marks what it touched to reconcile and never holds the next event, an activation a newer one superseded
// on its Location stops handling events, an event two activations hear is handled once (both shares), the Gate waits
// with deadlines, a failed boot scan is refused and run again, and a deleted session's parent hint goes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { Location } from "@opencode/schema/location";
import {
  createEffectActor,
  createEffectEventStreamLogic,
  createEffectLogic,
  setupEffect,
  waitFor,
} from "@xstate/effect";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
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

import { ActivationIdSchema } from "../../src/platform/activation-id.ts";
import { claimKey } from "../../src/platform/claims.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { hostLocationKey } from "../../src/platform/host-record.ts";
import { KeyedActorFamily, Mailroom } from "../../src/platform/mailroom.ts";
import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import {
  isShipShare,
  Leased,
  Refused,
  Station,
  StationDuties,
  stationDuties,
} from "../../src/platform/station.ts";
import type { HostEvent } from "../../src/platform/station.ts";
import { stationMachine } from "../../src/platform/station/machine/machine.ts";
import {
  LeaseTokenSchema,
  MarkSubscriptionSchema,
  RouteItemSchema,
  SHARE_DEADLINE,
  StationAddressSchema,
  TAP_BACKOFF,
} from "../../src/platform/station/protocol.ts";
import { ActivationAdmission } from "../../src/platform/tool.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";
import { readersFor } from "../machine-protocol/family-readers.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";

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
    readonly apply?: (event: HostEvent) => Effect.Effect<void, unknown>;
    readonly lost?: (token: string) => Effect.Effect<void>;
  } = {}
) =>
  stationDuties(
    parts.acquire ?? Effect.succeed(Leased.make({ token: "granted" })),
    parts.lost ?? (() => Effect.never),
    parts.boot ?? Effect.void,
    (resubscribed) =>
      Ref.update(world.gaps, (n) => n + 1).pipe(
        Effect.andThen(parts.gap?.(resubscribed) ?? Effect.void)
      ),
    Stream.unwrap(
      Effect.map(PubSub.subscribe(world.host), Stream.fromSubscription)
    ),
    parts.hear ?? ((event) => record(world.heard, event)),
    parts.apply ?? ((event) => record(world.applied, event)),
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
        Layer.provideMerge(writerCapabilities)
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

for (const first of ["host", "Mailroom"] as const) {
  test(`Station unregisters its tap in order when ${first} closes first`, () =>
    scenario((world) =>
      Effect.gen(function* closeInOrder() {
        const root = yield* Effect.scope;
        const mailbox = yield* Scope.fork(root, "sequential");
        const layer = yield* Scope.fork(root, "sequential");
        const host = yield* Scope.fork(root, "sequential");

        const services = yield* Layer.buildWithScope(
          Mailroom.layer.pipe(Layer.provideMerge(writerCapabilities)),
          mailbox
        );

        const mailroom = Context.get(services, Mailroom);
        const location = `close-first-${first}`;
        const opened = yield* Deferred.make<true>();
        const order = yield* Ref.make<string[]>([]);

        const note = (step: string) =>
          Ref.update(order, (steps) => [...steps, step]);

        const base = duties(world, {
          acquire: Effect.addFinalizer(() => note("lease released")).pipe(
            Effect.as(Leased.make({ token: "granted" }))
          ),
          boot: note("host duties"),
          gap: () => Deferred.succeed(opened, true).pipe(Effect.asVoid),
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

        const tapRegistered = () => {
          const value: unknown = Object.getOwnPropertyDescriptor(
            globalThis,
            Symbol.for("@rc312/opencode-directorate/taps@1")
          )?.value;

          assert.ok(
            Predicate.hasProperty(value, "locations") &&
              value.locations instanceof Map
          );

          return value.locations.has(location);
        };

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
        yield* Deferred.await(opened);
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
    ));
}

const checkLazyHearing = () =>
  scenario((world) =>
    Effect.gen(function* lazyHearing() {
      const symbol = Symbol.for("@rc312/opencode-directorate/heard@1");

      const descriptor = () =>
        Object.getOwnPropertyDescriptor(globalThis, symbol);

      assert.equal(descriptor(), undefined, "import did not install it");
      const a = yield* activate("lazy-live-ring", duties(world));
      yield* gapsReach(world, 1);
      assert.equal(
        descriptor(),
        undefined,
        "opening the tap did not install it"
      );

      yield* PubSub.publish(
        world.host,
        Object.assign(hostEvent("session.idle"), { id: null })
      );
      yield* flush;
      assert.deepEqual(yield* Ref.get(world.applied), [""]);
      assert.equal(
        descriptor(),
        undefined,
        "an event without an ID did not install it"
      );

      yield* PubSub.publish(world.host, hostEvent("session.idle"));
      yield* flush;
      const installed = descriptor();
      assert.ok(installed);
      assert.deepEqual(
        [installed.writable, installed.enumerable, installed.configurable],
        [false, false, false]
      );
      yield* a.close;
      assert.equal(descriptor()?.value, installed.value);
    })
  );

const runBun = promisify(execFile);

test("the live heard slot installs only on an ID-bearing event that reaches deduplication", async () => {
  if (process.env.DIRECTORATE_HEARD_PROBE === "1") {
    await checkLazyHearing();

    return;
  }

  // The nonconfigurable slot can already be installed by any test sharing this process.
  const { stderr } = await runBun(
    process.execPath,
    [
      "test",
      "--only-failures",
      "--test-name-pattern",
      "^the live heard slot installs only on an ID-bearing event that reaches deduplication$",
      import.meta.filename,
    ],
    {
      env: { ...process.env, DIRECTORATE_HEARD_PROBE: "1" },
      timeout: 30_000,
    }
  );

  assert.match(stderr, /^\s*1 pass$/mu);
});

test("the live heard ring keeps 512 distinct event IDs and does not refresh a duplicate", () =>
  scenario((world) =>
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
  ));

test("the two bounded shares consume the original host event and report their own failures in order", () => {
  expectWarnings(
    /the ship loop's share of a session\.idle event failed or ran past 30s/u
  );
  expectWarnings(
    /the review's share of a session\.idle event failed or ran past 30s/u
  );

  return scenario((world) =>
    Effect.gen(function* shareWindows() {
      const event = hostEvent("session.idle");
      const visible = new Array<string>();
      const receivedEvents = new Array<HostEvent>();

      const share = (label: string, received: HostEvent) =>
        Effect.sync(() => {
          receivedEvents.push(received);
          visible.push(label);
        }).pipe(Effect.andThen(Effect.never));

      const given = duties(world, {
        apply: (received) => share("review", received),
        hear: (received) => share("ship", received),
      });

      const a = yield* activate("bounded-host-shares", {
        ...given,
        missed: (kind, received) =>
          Effect.sync(() => {
            receivedEvents.push(received);
            visible.push(isShipShare(kind) ? "missed ship" : "missed review");
          }),
      });

      yield* gapsReach(world, 1);
      yield* PubSub.publish(world.host, event);
      yield* flush;
      assert.deepEqual(visible, ["ship"]);
      yield* TestClock.adjust("30 seconds");
      yield* flush;
      assert.deepEqual(visible.toSorted(), ["missed ship", "review", "ship"]);
      yield* TestClock.adjust("30 seconds");
      yield* flush;
      assert.deepEqual(visible.toSorted(), [
        "missed review",
        "missed ship",
        "review",
        "ship",
      ]);

      for (const received of receivedEvents) {
        assert.equal(
          received,
          event,
          "each callback receives the original host object"
        );
      }

      yield* a.close;
    })
  );
});

test("native taps keep first-registration order on a same-Location reopen and remove only the stopped activation", () =>
  scenario((world) =>
    Effect.gen(function* tapOrder() {
      const location = "native-tap-order";
      const end = yield* Deferred.make<true>();
      const reopened = yield* Deferred.make<true>();
      let opens = 0;

      const first = yield* activate(location, {
        ...duties(world, {
          gap: (resubscribed) =>
            resubscribed
              ? Deferred.succeed(reopened, true).pipe(Effect.asVoid)
              : Effect.void,
        }),
        subscribe: Stream.suspend(() => {
          opens += 1;

          return opens === 1
            ? Stream.fromEffect(Deferred.await(end)).pipe(Stream.drain)
            : Stream.never;
        }),
      });

      yield* gapsReach(world, 1);
      const second = yield* activate(location, duties(world));
      yield* gapsReach(world, 2);

      const slot = Object.getOwnPropertyDescriptor(
        globalThis,
        Symbol.for("@rc312/opencode-directorate/taps@1")
      );

      assert.ok(slot);
      assert.deepEqual(
        [slot.configurable, slot.enumerable, slot.writable],
        [false, false, false]
      );
      const value: unknown = slot.value;
      assert.ok(Predicate.hasProperty(value, "layout"));
      assert.equal(value.layout, 1);
      assert.ok(
        Predicate.hasProperty(value, "locations") &&
          value.locations instanceof Map
      );
      const { locations } = value;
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
      assert.equal(
        yield* Deferred.isDone(reopened),
        false,
        "superseded reopen skips the gap"
      );
      yield* first.close;
      assert.deepEqual(locations.get(location), [second.mailroom.epoch]);
      yield* second.close;
      assert.equal(locations.has(location), false);
    })
  ));

test("standby distinguishes the peer server from local lease failure and serves no hooks", () =>
  scenario((world) =>
    Effect.gen(function* standbyRefusals() {
      const peer = yield* activate("addressed-peer", {
        ...duties(world),
        acquire: Effect.succeed(Refused.make({ host: "peer-host", pid: 1729 })),
      });

      const unavailable = yield* activate("unavailable-lease", {
        ...duties(world),
        acquire: Effect.fail("fixture disk is unavailable"),
      });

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
      assert.equal(yield* Ref.get(world.gaps), 0);
      yield* peer.close;
      yield* unavailable.close;
    })
  ));

test("the Station layer binds hook and tool gates to one live actor, then both stop serving on close", () =>
  scenario((world) =>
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
  ));

test("the process fence refuses Mailroom admission and a new claim before Station closes", () =>
  scenario((world) =>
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

          const key = claimKey("ship", "new-writer-on-closed-activation");
          yield* claims.claim(key, "late", a.mailroom.epoch, () =>
            Promise.resolve()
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
  ));

test("losing a lease with no successor produces the lost-lease standby reason", () => {
  expectWarnings(/this server lost its lease: every writer stops/u);

  return scenario((world) =>
    Effect.gen(function* lostWithoutSuccessor() {
      const loss = yield* Deferred.make<true>();
      const watchStarted = yield* Deferred.make<string>();
      const token = "lease:以前";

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

test("a gap worker reports a defect during interruption but does not report plain cancellation", () => {
  expectWarnings(/could not reconcile after the event stream/u);

  return scenario((world) =>
    Effect.gen(function* interruptedGap() {
      const entered = yield* Deferred.make<true>();
      const cleaned = yield* Ref.make(false);

      const broken = yield* activate(
        "broken-gap-cleanup",
        duties(world, {
          gap: () =>
            Deferred.succeed(entered, true).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Ref.set(cleaned, true).pipe(
                  Effect.andThen(Effect.die("gap cleanup fixture"))
                )
              )
            ),
        })
      );

      yield* Deferred.await(entered);
      yield* broken.close;
      assert.equal(yield* Ref.get(cleaned), true);

      const cancelled = yield* activate(
        "cancelled-gap",
        duties(world, { gap: () => Effect.never })
      );

      yield* gapsReach(world, 2);
      yield* cancelled.close;
    })
  );
});

test("Station counts SUBSCRIBED before marking completes if a replacement stream ends early", () =>
  runPromise(
    Effect.gen(function* subscriptionReceipt() {
      const first = yield* Deferred.make<boolean>();
      const next = yield* Deferred.make<boolean>();
      const end = yield* Deferred.make<true>();
      let subscriptions = 0;

      const machine = stationMachine.provide({
        actions: { settle: () => Effect.void, standby: () => Effect.void },
        actors: {
          acquire: createEffectLogic(
            Effect.succeed(Leased.make({ token: "" }))
          ),
          boot: createEffectLogic(Effect.void),
          depose: createEffectLogic({
            effect: Effect.never,
            schemas: { input: StationAddressSchema },
          }),
          drain: createEffectLogic({
            effect: Effect.void,
            schemas: { input: StationAddressSchema },
          }),
          events: createEffectEventStreamLogic(
            Stream.suspend(() => {
              subscriptions += 1;

              const marker = Stream.make({
                item: subscriptions,
                type: "SUBSCRIBED" as const,
              });

              return marker.pipe(
                Stream.concat(
                  subscriptions === 1
                    ? Stream.fromEffect(Deferred.await(end)).pipe(Stream.drain)
                    : Stream.never
                )
              );
            })
          ),
          guard: createEffectLogic({
            effect: Effect.never,
            schemas: { input: LeaseTokenSchema },
          }),
          mark: createEffectLogic({
            effect: ({ input }) =>
              Deferred.succeed(
                subscriptions === 1 ? first : next,
                input.resubscribed
              ).pipe(Effect.andThen(Effect.never)),
            schemas: { input: MarkSubscriptionSchema },
          }),
          route: createEffectLogic({
            effect: Effect.never,
            schemas: { input: RouteItemSchema },
          }),
        },
      });

      const actor = yield* createEffectActor(machine, {
        input: {
          activation: ActivationIdSchema.make("early-terminal"),
          location: "early-terminal",
        },
      });

      assert.equal(yield* Deferred.await(first), false);
      yield* Deferred.succeed(end, true);
      yield* waitFor(actor, (snapshot) =>
        snapshot.matches({ active: { tap: "backoff" } })
      );
      yield* TestClock.adjust(TAP_BACKOFF);
      assert.equal(
        yield* Deferred.await(next),
        true,
        "the next marker is a reopen"
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("the real tap holds even a failed first pull behind its marking gate", () => {
  expectWarnings(/the host's event stream failed/u);

  return scenario((world) =>
    Effect.gen(function* gatedFailure() {
      const failed = yield* Deferred.make<true>();
      const marked = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      const reopened = yield* Deferred.make<boolean>();
      let subscriptions = 0;

      const given = duties(world, {
        gap: (resubscribed) =>
          resubscribed
            ? Deferred.succeed(reopened, resubscribed).pipe(Effect.asVoid)
            : Deferred.succeed(marked, true).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.asVoid
              ),
      });

      const activation = yield* activate("held-first-pull", {
        ...given,
        subscribe: Stream.suspend(() => {
          subscriptions += 1;

          return subscriptions === 1
            ? Stream.fromEffect(
                Deferred.succeed(failed, true).pipe(
                  Effect.andThen(Effect.fail("the first host pull failed"))
                )
              )
            : Stream.never;
        }),
      });

      yield* Deferred.await(failed);
      yield* Deferred.await(marked);
      yield* TestClock.adjust(TAP_BACKOFF);
      assert.equal(subscriptions, 1, "failure does not bypass the marker gate");
      yield* Deferred.succeed(release, true);
      yield* flush;
      yield* TestClock.adjust(TAP_BACKOFF);
      assert.equal(yield* Deferred.await(reopened), true);
      assert.equal(subscriptions, 2);
      yield* activation.close;
    })
  );
});

test("a named shutdown addresses the whole Location and neither foreign nor local shutdown reaches a share", () =>
  scenario((world) =>
    Effect.gen(function* addressedShutdown() {
      const location = Schema.decodeUnknownEffect(Location.Ref);
      const here = yield* location({ directory: "/w1b/shutdown" });

      const foreign = yield* location({
        directory: here.directory,
        workspaceID: "wrk_station-foreign",
      });

      const live = hostEvent("session.idle");
      const a = yield* activate(hostLocationKey(here), duties(world));

      yield* gapsReach(world, 1);
      yield* PubSub.publish(
        world.host,
        Object.assign(hostEvent("location.shutdown"), { location: foreign })
      );
      yield* PubSub.publish(world.host, live);
      yield* flush;
      assert.deepEqual(yield* Ref.get(world.heard), [idOf(live)]);
      assert.deepEqual(yield* Ref.get(world.applied), [idOf(live)]);

      yield* PubSub.publish(
        world.host,
        Object.assign(hostEvent("location.shutdown"), { location: here })
      );
      yield* flush;
      assert.equal(yield* a.mailroom.opened, false);
      assert.deepEqual(yield* Ref.get(world.heard), [idOf(live)]);
      assert.deepEqual(yield* Ref.get(world.applied), [idOf(live)]);
      yield* a.close;
    })
  ));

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

      assert.deepEqual(
        yield* Ref.get(world.heard),
        [idOf(during)],
        "the event the host sent while the gap was reconciled is heard"
      );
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

      assert.deepEqual(
        yield* Ref.get(world.missed),
        [`ship:${idOf(bad)}`],
        "the failed share's event is marked to reconcile, never dropped"
      );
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

      assert.deepEqual(
        yield* Ref.get(world.missed),
        [`ship:${idOf(stuck)}`],
        "the overdue share's event is marked to reconcile"
      );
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

      assert.deepEqual(
        yield* Ref.get(world.heard),
        [idOf(event)],
        "the second Location's tap never handled the event the first heard"
      );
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

test("a deleted session's parent hint goes once both shares heard it", () =>
  scenario((world) =>
    Effect.gen(function* parentHint() {
      const child = SessionIdSchema.make(`ses_child-${(unique += 1)}`);
      const parent = SessionIdSchema.make(`ses_parent-${(unique += 1)}`);
      const a = yield* activate(`loc-hint-${(unique += 1)}`, duties(world));
      yield* gapsReach(world, 1);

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
  ));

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
      claim: (key: string) => claimKey("ship", key),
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

test("a lease taken again while the last stand-down still drains boots only once the activation takes commands again, and a boot it refused is retried", () => {
  expectWarnings(
    /this server lost its lease/u,
    /standing down took longer than 30 seconds/u
  );

  return scenario((world) =>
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
            Effect.map((n) => Leased.make({ token: `grant-${n}` }))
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

test("a boot waiting for a stand-down that never finishes gives up after 30 seconds: tools are refused as not ready, and the scan runs again 15 seconds later, once the activation takes commands", () => {
  expectWarnings(
    /this server lost its lease/u,
    /standing down took longer than 30 seconds/u,
    /the boot scan failed; it runs again in 15 seconds[\s\S]*still draining after 30s/u
  );

  return scenario((world) =>
    Effect.gen(function* boundedBoot() {
      const lose = yield* Deferred.make<true>();
      const landed = yield* Deferred.make<true>();
      const grants = yield* Ref.make(0);
      const boots = yield* Ref.make(0);

      const a = yield* activate(
        `loc-boot-bound-${(unique += 1)}`,
        duties(world, {
          acquire: Ref.updateAndGet(grants, (n) => n + 1).pipe(
            Effect.map((n) => Leased.make({ token: `grant-${n}` }))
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
        /could not finish adopting/u,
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

test("reconciling a gap that runs past the share deadline holds new events no longer than that", () => {
  expectWarnings(/reconciling after the event stream ran past 30s/u);

  return scenario((world) =>
    Effect.gen(function* boundedGap() {
      const next = hostEvent("session.idle", { sessionID: "ses_after-gap" });

      const a = yield* activate(
        `loc-gap-wedged-${(unique += 1)}`,
        duties(world, { gap: () => Effect.never })
      );

      yield* gapsReach(world, 1);
      yield* PubSub.publish(world.host, next);
      yield* flush;
      assert.deepEqual(yield* Ref.get(world.heard), [], "new events wait");

      yield* TestClock.adjust(SHARE_DEADLINE);
      yield* flush;
      assert.deepEqual(
        yield* Ref.get(world.heard),
        [idOf(next)],
        "the gap held the tap past the share deadline"
      );
      yield* a.close;
    })
  );
});
