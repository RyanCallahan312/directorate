import { test } from "bun:test";
import assert from "node:assert/strict";

import { Location } from "@opencode/schema/location";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  Struct,
  Clock,
  Context,
  Data,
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
import { Path } from "effect/Path";
import { TestClock } from "effect/testing";

import { ReviewObservation } from "../../src/dispatch/dispatch.ts";
import type { ObservedSchema } from "../../src/dispatch/dispatch.ts";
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
import { LeaseTokenSchema } from "../../src/records/lease/token.ts";
import {
  RecordCommit,
  RecordCreation,
  Records,
} from "../../src/records/records.ts";
import { BackgroundWrite } from "../../src/seal/door.ts";
import { Seal } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { ReviewDoor } from "../../src/seal/sessions.ts";
import { coldReviewLayer } from "../cold-prep.ts";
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

class StationHandlerFailed extends Data.TaggedError("StationHandlerFailed")<{
  readonly message: string;
}> {}

const hostAt = Effect.fnUntraced(function* hostAt(directory: string) {
  const location = yield* Schema.decodeEffect(Location.Ref)({ directory });

  return Host.of(
    // SAFETY: Station only reads Location; the unarmed observer may also read the marker.
    fromPartial<Host["Service"]>({
      location,
      session: { instructions: { entry: { list: () => Effect.succeed([]) } } },
    })
  );
});

const stationEvent = (id: string) =>
  // SAFETY: the tap and the recording duties read only the id, type and session id.
  fromPartial<HostEvent>({
    data: { sessionID: id },
    id,
    type: "session.idle",
  });

test(
  "Station protocol: a held handler gates delivery of the next buffered event and a failure does not stop the tap",
  { timeout: 5000 },
  async () => {
    expectWarnings(/station injected handler failure/u);

    await runProtocol(
      Effect.gen(function* stationScenario() {
        const host = yield* hostAt(repo());
        const trace = protocolTrace();
        const context = yield* protocolContext(host, trace);

        const services = yield* Layer.build(Station.live).pipe(
          Effect.provideContext(context)
        );

        const station = Context.get(services, Station);
        const gate = yield* hold;
        const first = stationEvent("ses_protocol-first");
        const second = stationEvent("ses_protocol-second");
        const source = yield* Queue.unbounded<HostEvent>();
        const seen: string[] = [];

        const add = (point: string) =>
          Effect.sync(() => {
            seen.push(point);
          });

        const duties = stationDuties(
          Effect.succeed(
            Leased.make({ token: LeaseTokenSchema.make("protocol-station") })
          ),
          () => Effect.never,
          Effect.void,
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
                  Effect.andThen(
                    Effect.fail(
                      new StationHandlerFailed({
                        message: "station injected handler failure",
                      })
                    )
                  )
                )
              : add("handled two").pipe(Effect.andThen(trace.store("routed"))),
          Effect.succeedNone
        );

        yield* station.start.pipe(
          Effect.provideService(StationDuties, StationDuties.of(duties))
        );
        yield* Queue.offerAll(source, [first, second]);
        yield* Effect.gen(function* routeItems() {
          yield* gate.entered;
          yield* TestClock.adjust(1);
          assert.deepEqual(seen, ["pull one", "pull two"]);
          yield* gate.letGo;
          yield* trace.until((event) => event.kind === "store");
          assert.deepEqual(seen, ["pull one", "pull two", "handled two"]);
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
  async () => {
    await runProtocol(
      Effect.gen(function* leaseScenario() {
        const path = yield* Path;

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
        assert.ok(first !== undefined && first !== "");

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
    );
  }
);

test(
  "Observer protocol: same seal at a new phase, then follows a writer change",
  { timeout: 5000 },
  async () => {
    await runProtocol(
      Effect.gen(function* observeHandover() {
        const directory = repo();
        const host = yield* hostAt(directory);
        const a = yield* protocolContext(host, protocolTrace());
        const b = yield* protocolContext(host, protocolTrace());

        const build = (base: typeof a) =>
          Layer.build(
            coldReviewLayer.pipe(Layer.provide(Layer.succeedContext(base)))
          );

        const creation = Context.get(a, RecordCreation);
        const revisions = Context.get(a, RecordCommit);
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

        yield* creation.create(
          seal.id,
          revisions.commit(seal.id, {
            ledger: emptyLedger,
            out: undefined,
            seal,
          })
        );
        const seen = yield* Queue.unbounded<typeof ObservedSchema.Type>();
        const observation = Context.get(newer, ReviewObservation);
        const door = Context.get(newer, ReviewDoor);

        const observing = yield* observation.observe(seal.id).pipe(
          Stream.tap((value) => Queue.offer(seen, value)),
          Stream.takeUntil(
            ({ seal: observed }) => observed.description === "new writer"
          ),
          Stream.runDrain,
          Effect.forkChild
        );

        const first = yield* Queue.take(seen);
        assert.equal(first.phase, "normal");
        const claim = reviewClaim(seal.id);
        assert.equal(yield* claims.holderOf(claim), undefined);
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
              seal: Seal.make(
                Struct.assign(current, { description: "new writer" } as const)
              ),
            })
          )
          .pipe(Effect.forkChild);

        yield* Fiber.join(writing);
        yield* Fiber.join(observing);
        const latest = (yield* Queue.takeAll(seen)).at(-1);
        assert.ok(latest, "observation ended at a writer change");
        assert.equal(latest.seal.id, seal.id);
        assert.equal(latest.seal.description, "new writer");
        assert.equal(
          (yield* claims.holderOf(claim))?.epoch,
          Context.get(b, Mailroom).epoch
        );
      })
    );
  }
);
