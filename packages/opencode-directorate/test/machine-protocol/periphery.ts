import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { Location } from "@opencode/schema/location";
import {
  Clock,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";

import { reviewClaim, WriterClaims } from "../../src/platform/claims.ts";
import { Host } from "../../src/platform/host.ts";
import { Mailroom } from "../../src/platform/mailroom.ts";
import {
  Leased,
  Station,
  StationDuties,
  stationDuties,
} from "../../src/platform/station.ts";
import type { HostEvent } from "../../src/platform/station.ts";
import { ServerLease } from "../../src/records/lease.ts";
import { LEASE_FILE } from "../../src/records/lease/file.ts";
import { LeaseGranted } from "../../src/records/lease/protocol.ts";
import { Records } from "../../src/records/records.ts";
import { BackgroundWrite } from "../../src/seal/door.ts";
import { Seal } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { ReviewReconciliation } from "../../src/seal/seal.ts";
import type { ObservedSchema } from "../../src/seal/sessions.ts";
import { ReviewDoor, ReviewObservation } from "../../src/seal/sessions.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { repo, stateConfig } from "../harness.ts";
import { expectWarnings } from "../logs.ts";
import {
  hold,
  protocolContext,
  protocolTrace,
  runProtocol,
} from "../machine-protocol.ts";

const HEARTBEAT_MS = 15_000;

const hostAt = Effect.fnUntraced(function* hostAt(directory: string) {
  const location = yield* Schema.decodeEffect(Location.Ref)({ directory });

  return Host.of(
    // SAFETY: Station only reads Location; the unarmed observer may also read the marker.
    Object.assign(Object.create(null) as Host["Service"], {
      location,
      session: { instructions: { entry: { list: () => Effect.succeed([]) } } },
    })
  );
});

const stationEvent = (id: string) =>
  // SAFETY: the tap and the recording duties read only the id, type and session id.
  Object.assign(Object.create(null) as HostEvent, {
    data: { sessionID: id },
    id,
    type: "session.idle",
  });

test(
  "Station protocol: a held share gates the next host pull; a failure is marked without stopping the tap",
  { timeout: 5000 },
  (t) => {
    expectWarnings(/station injected share failure/u);

    return runProtocol(
      t,
      Effect.gen(function* stationScenario() {
        const host = yield* hostAt(repo());
        const trace = protocolTrace();
        const context = yield* protocolContext(host, trace);

        const services = yield* Layer.build(Station.layer).pipe(
          Effect.provideContext(context)
        );

        const station = Context.get(services, Station);
        const gate = yield* hold;
        const first = stationEvent("ses_protocol-first");
        const second = stationEvent("ses_protocol-second");
        const source = yield* Queue.unbounded<HostEvent>();
        const missed = yield* Deferred.make<true>();
        const seen: string[] = [];

        const add = (point: string) =>
          Effect.sync(() => {
            seen.push(point);
          });

        const duties = stationDuties(
          Effect.succeed(Leased.make({ token: "protocol-station" })),
          () => Effect.never,
          Effect.void,
          () => Effect.void,
          Stream.fromEffectRepeat(
            Queue.take(source).pipe(
              Effect.tap((event) =>
                add(event === first ? "pull one" : "pull two")
              )
            )
          ),
          (event) =>
            event === first
              ? gate.wait.pipe(
                  Effect.andThen(Effect.fail("station injected share failure"))
                )
              : add("ship two"),
          (event) =>
            add(event === first ? "review one" : "review two").pipe(
              Effect.tap(() =>
                event === second ? trace.store("routed") : Effect.void
              )
            ),
          Effect.succeedNone,
          (share, event) =>
            Effect.sync(() => {
              assert.equal(event, first);
              assert.equal(share, "ship");
            }).pipe(
              Effect.andThen(Deferred.succeed(missed, true)),
              Effect.asVoid
            )
        );

        yield* station.start.pipe(
          Effect.provideService(StationDuties, StationDuties.of(duties))
        );
        yield* Queue.offerAll(source, [first, second]);
        yield* Effect.gen(function* routeItems() {
          yield* gate.entered;
          yield* TestClock.adjust(1);
          assert.deepEqual(seen, ["pull one"]);
          yield* gate.letGo;
          yield* trace.until((event) => event.kind === "store");
          assert.deepEqual(seen, [
            "pull one",
            "review one",
            "pull two",
            "ship two",
            "review two",
          ]);
          yield* TestClock.adjust(1);
          assert.ok(
            yield* Deferred.isDone(missed),
            "the failed share is marked for reconciliation"
          );
        }).pipe(Effect.ensuring(gate.letGo));
      })
    );
  }
);

const isGranted = Schema.is(LeaseGranted);

const leaseRecord = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ pid: Schema.Finite, token: Schema.NonEmptyString })
  )
);

test(
  "Lease protocol: the link publishes a whole holding and only its last user vacates it",
  { timeout: 5000 },
  (t) =>
    runProtocol(
      t,
      Effect.gen(function* leaseScenario() {
        const context = yield* protocolContext(
          yield* hostAt(repo()),
          protocolTrace()
        );

        const native = Context.get(context, FileSystem.FileSystem);
        const trace: string[] = [];
        const before = yield* hold;
        const after = yield* hold;

        const fs = FileSystem.FileSystem.of({
          ...native,
          link: (from, to) =>
            Effect.gen(function* publishLease() {
              const publishing = path.basename(to) === LEASE_FILE;
              const first = publishing && trace.length === 0;

              if (first) {
                yield* before.wait;
              }

              yield* native.link(from, to);

              if (publishing) {
                trace.push(to);
              }

              if (first) {
                yield* after.wait;
              }
            }),
        });

        const lease = yield* ServerLease.pipe(
          Effect.provide(ServerLease.layer.pipe(Layer.provide(stateConfig))),
          Effect.provideContext(Context.add(context, FileSystem.FileSystem, fs))
        );

        const one = yield* Scope.fork(yield* Effect.scope);
        const two = yield* Scope.fork(yield* Effect.scope);
        const files = lease.roots.map((root) => path.join(root, LEASE_FILE));
        const [first] = files;
        assert.ok(first);

        const a = yield* Effect.gen(function* cutAtLink() {
          const acquiring = yield* Scope.provide(lease.acquire, one).pipe(
            Effect.forkChild
          );

          yield* before.entered;
          assert.equal(yield* native.exists(first), false);
          assert.equal(acquiring.pollUnsafe(), undefined);
          yield* before.letGo;
          yield* after.entered;

          const published = yield* leaseRecord(
            yield* native.readFileString(first)
          );

          assert.equal(published.pid, process.pid);
          assert.equal(
            acquiring.pollUnsafe(),
            undefined,
            "physical publication precedes acquire's return"
          );
          yield* after.letGo;
          const acquired = yield* Fiber.join(acquiring);
          assert.ok(isGranted(acquired));
          assert.ok(acquired.token.includes(published.token));

          return acquired;
        }).pipe(Effect.ensuring(before.letGo), Effect.ensuring(after.letGo));

        const b = yield* Scope.provide(lease.acquire, two);
        assert.ok(isGranted(a) && isGranted(b));
        assert.equal(a.token, b.token);
        assert.deepEqual(trace, files);
        yield* Scope.close(one, Exit.void);
        yield* TestClock.adjust(HEARTBEAT_MS);

        for (const file of files) {
          assert.ok(
            yield* native.exists(file),
            "a second activation still holds the lease"
          );
        }

        yield* Scope.close(two, Exit.void);

        for (const file of files) {
          assert.ok(
            !(yield* native.exists(file)),
            "the last user's release vacates the lease"
          );
        }
      })
    )
);

test(
  "Observer protocol: same seal at a new phase, then follows a writer change",
  { timeout: 5000 },
  (t) =>
    runProtocol(
      t,
      Effect.gen(function* observeHandover() {
        const directory = repo();
        const host = yield* hostAt(directory);
        const a = yield* protocolContext(host, protocolTrace());
        const b = yield* protocolContext(host, protocolTrace());

        const build = (base: typeof a) =>
          Layer.build(
            reviewLayer.pipe(Layer.provide(Layer.succeedContext(base)))
          );

        const old = yield* build(a);
        const records = Context.get(a, Records);
        const claims = Context.get(a, WriterClaims);
        const start = DateTime.makeUnsafe(0);

        const seal = bareSeal({
          createdAt: start,
          deadline: DateTime.add(start, { minutes: 10 }),
          host: directory,
          id: SealIdSchema.make("directorate-20260101000000-0b5e00"),
          repo: directory,
        });

        const readAtDrain = yield* Deferred.make<true>();
        const observerStore = Context.get(b, Records);

        const newer = yield* build(
          Context.add(
            b,
            Records,
            Records.of({
              ...observerStore,
              version: (id) =>
                observerStore
                  .version(id)
                  .pipe(
                    Effect.tap(() =>
                      Clock.currentTimeMillis.pipe(
                        Effect.flatMap((now) =>
                          now < seal.window.drainsAt
                            ? Effect.void
                            : Deferred.succeed(readAtDrain, true).pipe(
                                Effect.asVoid
                              )
                        )
                      )
                    )
                  ),
            })
          )
        );

        yield* records.create(seal.id, records.saveBoth(seal, emptyLedger));
        yield* Context.get(old, ReviewReconciliation).hydrateReview(seal.id);
        const seen = yield* Queue.unbounded<typeof ObservedSchema.Type>();
        const observation = Context.get(newer, ReviewObservation);
        const door = Context.get(newer, ReviewDoor);

        const observing = yield* observation.observe(seal.id).pipe(
          Stream.tap((value) => Queue.offer(seen, value)),
          Stream.take(3),
          Stream.runDrain,
          Effect.forkChild
        );

        const first = yield* Queue.take(seen);
        assert.equal(first.phase, "normal");
        const claim = reviewClaim(seal.id);
        assert.equal(
          (yield* claims.holderOf(claim))?.epoch,
          Context.get(a, Mailroom).epoch
        );
        yield* TestClock.adjust(seal.window.drainsAt);
        yield* Deferred.await(readAtDrain);
        yield* TestClock.adjust(1);
        const phase = yield* Queue.poll(seen);
        assert.ok(
          Option.isSome(phase),
          "the observer suppressed the same seal at a new phase"
        );
        assert.equal(phase.value.phase, "drain");
        assert.equal(
          phase.value.seal,
          first.seal,
          "remote observation reuses the same seal at a new phase"
        );

        const writing = yield* door
          .mutate(seal.id, BackgroundWrite.make({}), ({ seal: current }) =>
            Effect.succeed({
              out: undefined,
              seal: Seal.make({ ...current, description: "new writer" }),
            })
          )
          .pipe(Effect.forkChild);

        yield* Fiber.join(writing);
        yield* Fiber.join(observing);
        const third = yield* Queue.poll(seen);
        assert.ok(Option.isSome(third), "observation ended at a writer change");
        assert.equal(third.value.seal.id, seal.id);
        assert.equal(
          (yield* claims.holderOf(claim))?.epoch,
          Context.get(b, Mailroom).epoch
        );
      })
    )
);
