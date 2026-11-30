import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";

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
  Option,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";

import { Claims } from "../src/platform/claims.ts";
import { Mailroom } from "../src/platform/mailroom.ts";
import { oweEvent } from "../src/platform/owed-events.ts";
import {
  Leased,
  Station,
  StationDuties,
  stationDuties,
  TappedAt,
} from "../src/platform/station.ts";
import type { HostEvent } from "../src/platform/station.ts";
import { expectWarnings, runPromise, verifyLogs } from "./logs.ts";
import { check } from "./property.ts";

afterEach(verifyLogs);

class ShareFailed extends Data.TaggedError("ScheduleShareFailed") {}

class StreamLost extends Data.TaggedError("ScheduleStreamLost") {}

const Schedule = Schema.Struct({
  end: Schema.Boolean,
  foreignCopies: Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 1 })),
  reverse: Schema.Boolean,
});

const hostEvent = (name: string): HostEvent =>
  // SAFETY: the tap consumes only the event identity/type, and the duties only its identity.
  Object.assign(Object.create(null) as HostEvent, {
    created: 0,
    data: {},
    id: `schedule-${randomUUID()}-${name}`,
    type: "session.idle",
  });

const run = (schedule: typeof Schedule.Type) =>
  Effect.gen(function* runSchedule() {
    expectWarnings(/review's share .* event failed/u);

    if (!schedule.end) {
      expectWarnings(/host's event stream failed/u);
    }

    const parent = yield* Scope.Scope;
    const claims = yield* Claims;
    const clock = yield* Clock.Clock;
    const shared = hostEvent("shared");
    const other = hostEvent("other");
    const after = hostEvent("after");
    const missed = yield* Latch.make();
    const processedOther = yield* Latch.make();
    const processedAfter = yield* Latch.make();
    const namespace = randomUUID();
    const log = new Array<string>();
    let failOnce = true;

    const record = (message: string) =>
      Effect.sync(() => {
        log.push(message);
      });

    const start = (label: "owing" | "foreign") =>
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
            Layer.provideMerge(Mailroom.layer),
            Layer.provide(Layer.succeed(Claims, claims))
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
            yield* record(`${label}:review:${event.id}`);

            if (label === "owing" && event === shared && failOnce) {
              failOnce = false;
              const tapped = yield* TappedAt;
              assert.equal(Option.getOrUndefined(tapped), location);
              yield* oweEvent(Option.getOrThrow(tapped), event);

              return yield* new ShareFailed();
            }

            if (event === other) {
              yield* processedOther.open;
            }

            if (event === after) {
              yield* processedAfter.open;
            }
          });

        const duties = stationDuties(
          Effect.succeed(Leased.make({ token: label })),
          () => Effect.never,
          Effect.void,
          (resubscribed) => record(`${label}:gap:${resubscribed}`),
          subscribe,
          (event) => record(`${label}:ship:${event.id}`),
          apply,
          Effect.succeedNone,
          (share, event) =>
            record(`${label}:missed:${share}:${event.id}`).pipe(
              Effect.andThen(missed.open),
              Effect.asVoid
            )
        );

        yield* Context.get(services, Station).start.pipe(
          Effect.provideService(StationDuties, duties),
          Effect.provideService(Clock.Clock, observedClock),
          Scope.provide(scope)
        );

        return { backingOff, queue: yield* Queue.take(streams), streams };
      });

    const first = yield* start(schedule.reverse ? "foreign" : "owing");
    const second = yield* start(schedule.reverse ? "owing" : "foreign");

    const [owing, foreign] = schedule.reverse
      ? [second, first]
      : [first, second];

    yield* Queue.offer(owing.queue, shared);
    yield* missed.await;
    yield* Queue.offerAll(foreign.queue, [
      ...Array.from({ length: schedule.foreignCopies }, () => shared),
      other,
    ]);
    yield* processedOther.await;
    assert.ok(
      !log.includes(`foreign:ship:${shared.id}`),
      "foreign tap skips already-heard live ID"
    );
    assert.ok(
      !log.includes(`foreign:review:${shared.id}`),
      "foreign tap cannot replay owed payload"
    );

    yield* schedule.end
      ? Queue.end(owing.queue)
      : Queue.fail(owing.queue, new StreamLost());

    yield* owing.backingOff.await;
    yield* TestClock.adjust(4999);
    assert.equal(
      yield* Queue.size(owing.streams),
      0,
      "backoff not yet elapsed"
    );
    yield* TestClock.adjust(1);
    const next = yield* Queue.take(owing.streams);
    yield* Queue.offer(next, after);
    yield* processedAfter.await;
    assert.deepEqual(
      log.filter((entry) => entry.endsWith(`:${shared.id}`)),
      [
        `owing:ship:${shared.id}`,
        `owing:review:${shared.id}`,
        `owing:missed:review:${shared.id}`,
        `owing:review:${shared.id}`,
      ],
      "replay is Review-only and bypasses live ID dedupe"
    );
    const gap = log.indexOf("owing:gap:true");
    const replay = log.lastIndexOf(`owing:review:${shared.id}`);
    assert.ok(
      gap !== -1 &&
        gap < replay &&
        replay < log.indexOf(`owing:ship:${after.id}`)
    );

    return true;
  }).pipe(Effect.scoped, Effect.provide([Claims.layer, TestClock.layer()]));

test("Station schedules scope live dedupe to the process and owed replay to the Location", () =>
  runPromise(
    Effect.gen(function* cases() {
      yield* run({ end: false, foreignCopies: 1, reverse: true });
      yield* check(Arbitrary.schema(Schedule), run, {
        runs: 12,
        seed: process.env.DIRECTORATE_SCHEDULE_SEED ?? 0x5b_19,
      });
    })
  ));
