import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import type { Cause } from "effect";
import {
  Arbitrary,
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Fiber,
  Latch,
  Layer,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { TestClock } from "effect/testing";

import { writerCapabilities } from "../../src/platform/claims.ts";
import { Mailroom } from "../../src/platform/mailroom.ts";
import {
  Leased,
  Station,
  StationDuties,
  stationDuties,
} from "../../src/platform/station.ts";
import type { HostEvent } from "../../src/platform/station.ts";
import { LeaseTokenSchema } from "../../src/records/lease/token.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";
import { check } from "../property.ts";

afterEach(verifyLogs);

class ApplyFailed extends Data.TaggedError("ScheduleApplyFailed") {}

class StreamLost extends Data.TaggedError("ScheduleStreamLost") {}

const Schedule = Schema.Struct({
  end: Schema.Boolean,
  foreignCopies: Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 1 })),
  reverse: Schema.Boolean,
});

const hostEvent = (namespace: string, name: string): HostEvent =>
  // SAFETY: the tap consumes only the event identity/type, and the duties only its identity.
  Object.assign(Object.create(null) as HostEvent, {
    created: 0,
    data: {},
    id: `schedule-${namespace}-${name}`,
    type: "session.idle",
  });

const run = (schedule: typeof Schedule.Type) =>
  Effect.gen(function* runSchedule() {
    expectWarnings(
      /could not handle session\.idle event[\s\S]*ScheduleApplyFailed/u
    );

    if (!schedule.end) {
      expectWarnings(/host's event stream failed/u);
    }

    const parent = yield* Scope.Scope;
    const clock = yield* Clock.Clock;
    const random = yield* SecureRandom.SecureRandom;
    const namespace = yield* random.uuidV4();
    const shared = hostEvent(namespace, "shared");
    const other = hostEvent(namespace, "other");
    const after = hostEvent(namespace, "after");
    const failed = yield* Latch.make();
    const processedOther = yield* Latch.make();
    const processedAfter = yield* Latch.make();
    const log = new Array<string>();
    let failOnce = true;

    const record = (message: string) =>
      Effect.sync(() => {
        log.push(message);
      });

    const start = (label: "origin" | "foreign") =>
      Effect.gen(function* startTap() {
        const scope = yield* Scope.fork(parent);
        const location = `${namespace}:${label}`;

        const streams =
          yield* Queue.unbounded<
            Queue.Queue<HostEvent, StreamLost | Cause.Done>
          >();

        const backingOff = yield* Latch.make();

        const observedClock = {
          ...clock,
          sleep: (duration: Duration.Duration) =>
            Effect.gen(function* armBackoff() {
              const sleeper = yield* Effect.forkChild(clock.sleep(duration), {
                startImmediately: true,
              });

              if (Duration.toMillis(duration) === 5000) {
                yield* backingOff.open;
              }

              yield* Fiber.join(sleeper);
            }),
        };

        const services = yield* Layer.buildWithScope(
          Station.layerAt(location).pipe(
            Layer.provideMerge(
              Mailroom.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto))
            )
          ),
          scope
        ).pipe(Effect.provideService(Clock.Clock, observedClock));

        const subscribe = Stream.unwrap(
          Effect.gen(function* subscribe() {
            const queue = yield* Queue.unbounded<
              HostEvent,
              StreamLost | Cause.Done
            >();

            yield* Queue.offer(streams, queue);

            return Stream.fromQueue(queue);
          })
        );

        const apply = (event: HostEvent) =>
          Effect.gen(function* applyShare() {
            yield* record(`${label}:event:${event.id}`);

            if (label === "origin" && event === shared && failOnce) {
              failOnce = false;
              yield* failed.open;

              return yield* new ApplyFailed();
            }

            if (event === other) {
              yield* processedOther.open;
            }

            if (event === after) {
              yield* processedAfter.open;
            }
          });

        const duties = stationDuties(
          Effect.succeed(Leased.make({ token: LeaseTokenSchema.make(label) })),
          () => Effect.never,
          Effect.void,
          subscribe,
          apply,
          Effect.succeedNone
        );

        yield* Context.get(services, Station).start.pipe(
          Effect.provideService(StationDuties, duties),
          Effect.provideService(Clock.Clock, observedClock),
          Scope.provide(scope)
        );

        return { backingOff, queue: yield* Queue.take(streams), streams };
      });

    const first = yield* start(schedule.reverse ? "foreign" : "origin");
    const second = yield* start(schedule.reverse ? "origin" : "foreign");

    const [origin, foreign] = schedule.reverse
      ? [second, first]
      : [first, second];

    yield* Queue.offer(origin.queue, shared);
    yield* failed.await;
    yield* Queue.offerAll(foreign.queue, [
      ...Array.from({ length: schedule.foreignCopies }, () => shared),
      other,
    ]);
    yield* processedOther.await;
    assert.ok(
      !log.includes(`foreign:event:${shared.id}`),
      "dedupe spans Locations"
    );

    yield* schedule.end
      ? Queue.end(origin.queue)
      : Queue.fail(origin.queue, new StreamLost());

    yield* origin.backingOff.await;
    yield* TestClock.adjust(4999);
    assert.equal(
      yield* Queue.size(origin.streams),
      0,
      "backoff not yet elapsed"
    );
    yield* TestClock.adjust(1);
    const next = yield* Queue.take(origin.streams);
    yield* Queue.offerAll(next, [shared, after]);
    yield* processedAfter.await;
    assert.deepEqual(
      log,
      [
        `origin:event:${shared.id}`,
        `foreign:event:${other.id}`,
        `origin:event:${after.id}`,
      ],
      "the failed event is not replayed and remains deduplicated after resubscription"
    );

    return true;
  }).pipe(
    Effect.scoped,
    Effect.provide([
      writerCapabilities,
      TestClock.layer(),
      SecureRandom.layerWebCrypto,
    ])
  );

test("Station schedules preserve process-wide live dedupe across resubscription", () =>
  runPromise(
    Effect.gen(function* cases() {
      yield* run({ end: false, foreignCopies: 1, reverse: true });
      yield* check(Arbitrary.schema(Schedule), run, {
        runs: 12,
        seed: process.env["DIRECTORATE_SCHEDULE_SEED"] ?? 0x5b_19,
      });
    })
  ));
