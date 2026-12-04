import { afterEach, test } from "bun:test";
// The subagent tool's after-hook finds the review a call was launched for without bringing any review up or claiming
// it (plan §2.3, R6). The hook returns at its 10-second deadline while another activation keeps the writer; the
// activation owns the queued result, which settles the launch once the review is free.
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  Clock,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Tracer,
} from "effect";
import { TestClock } from "effect/testing";

import { Dispatch } from "../../src/feature/dispatch/lifecycle.ts";
import { Ledger } from "../../src/feature/ledger/entry.ts";
import { HOOK_DEADLINE } from "../../src/platform/hook-deadline.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { reviewClaim } from "../../src/platform/platform.ts";
import { Seal } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import {
  BackgroundWrite,
  LaunchOrigins,
  openReview,
  ReviewDoor,
} from "../../src/seal/seal.ts";
import {
  dispatchConsumer,
  loadPlugin,
  makeHost,
  newSession,
} from "../dispatch-property-support.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { slotMap } from "../overlap/slots.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";
import { wallSleep } from "../wall-sleep.ts";

afterEach(verifyLogs);

const STARTED = DateTime.toEpochMillis(
  DateTime.makeUnsafe("2026-10-12T10:00:00.000Z")
);

const LEAD = SessionIdSchema.make("ses_origin-lead");
const CHILD = SessionIdSchema.make("ses_origin-child");
const CALL = CallIdSchema.make("call-origin");
const SEAL = SealIdSchema.make("directorate-20261012100000-0a1b2c");

/** The spans of a scan of the store: each reads every seal it holds. */
const STORE_SCANS = new Set([
  "Records.list",
  "Records.listWithout",
  "Records.openSeals",
]);

const returnedWhileHeld = (evicted: boolean) =>
  Effect.gen(function* origin() {
    yield* TestClock.setTime(STARTED);
    const fs = yield* FileSystem.FileSystem;

    const stateDir = yield* fs.makeTempDirectoryScoped({
      prefix: "directorate-origin-",
    });

    const host = yield* makeHost;
    host.sessions.set(LEAD, newSession("directorate_liaison"));
    host.sessions.set(CHILD, newSession("directorate_auditor", LEAD));

    // The activation that holds the review (B), then the one the subagent tool returns to (A): A's hooks are the
    // host's now.
    const holder = yield* loadPlugin(host, stateDir);

    yield* openReview(
      SEAL,
      Effect.succeed({
        ledger: Ledger.make({ entries: [], notes: [] }),
        out: undefined,
        seal: bareSeal({
          budgetMinutes: 60,
          children: [
            new Dispatch({
              agent: "directorate_auditor",
              call: CALL,
              prompt: "question: q",
              startedAt: DateTime.makeUnsafe(STARTED),
              status: "launching",
            }),
          ],
          createdAt: DateTime.makeUnsafe(STARTED),
          deadline: DateTime.makeUnsafe(STARTED + 60 * 60_000),
          id: SEAL,
          ownerSession: LEAD,
        }),
      })
    ).pipe(holder.provide);
    yield* holder.record(LEAD, SEAL);

    // B runs the review, recorded the launch, and is busy with a long command it will not step down from until done.
    yield* holder.provide(
      LaunchOrigins.use((origins) => origins.launch(CALL, SEAL, LEAD))
    );

    if (evicted) {
      yield* useProcessClaims((claims) =>
        Effect.forEach(
          Array.from({ length: 4096 }, (_, n) => `call-origin-newer-${n}`),
          (call) => claims.hintLaunch(call, SEAL),
          { discard: true }
        )
      ).pipe(Effect.provide(writerCapabilities));
    }

    const waitingForWrite = yield* Deferred.make<true>();
    const writeHandled = yield* Deferred.make<true>();
    const deadlineArmed = yield* Deferred.make<true>();
    const clock = yield* Clock.Clock;

    const watchedClock: Clock.Clock = {
      ...clock,
      sleep: (duration) =>
        Effect.gen(function* watchDeadline() {
          if (
            Duration.toMillis(duration) === Duration.toMillis(HOOK_DEADLINE) &&
            (yield* Deferred.isDone(waitingForWrite))
          ) {
            // Register the sleep before waking the test that advances the clock.
            const timer = yield* Effect.forkChild(clock.sleep(duration), {
              startImmediately: true,
            });

            yield* Deferred.succeed(deadlineArmed, true);

            return yield* Fiber.join(timer);
          }

          return yield* clock.sleep(duration);
        }),
    };

    const returning = yield* loadPlugin(
      host,
      stateDir,
      Effect.gen(function* watchPostedWrite() {
        const door = yield* ReviewDoor;

        yield* dispatchConsumer.pipe(
          Effect.provideService(Clock.Clock, watchedClock),
          Effect.provideService(ReviewDoor, {
            ...door,
            post: (seal, writer, transition, then) =>
              door
                .post(seal, writer, transition, (exit) =>
                  then(exit).pipe(
                    Effect.andThen(Deferred.succeed(writeHandled, true)),
                    Effect.asVoid
                  )
                )
                .pipe(
                  Effect.map(({ afterHandled }) => ({
                    afterHandled: Deferred.succeed(waitingForWrite, true).pipe(
                      Effect.andThen(afterHandled)
                    ),
                  }))
                ),
          })
        );
      })
    );

    const entered = yield* Deferred.make<true>();
    const release = yield* Deferred.make<true>();

    // However the test ends, the long command is let go before the plugin closes (closing waits for it).
    yield* Effect.addFinalizer(() => Deferred.succeed(release, true));

    const long = yield* holder
      .provide(
        ReviewDoor.use((door) =>
          door.mutate(SEAL, BackgroundWrite.make({}), ({ seal }) =>
            Deferred.succeed(entered, true).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({
                out: undefined,
                seal: Seal.make({ ...seal, description: "held by B" }),
              })
            )
          )
        )
      )
      .pipe(Effect.forkChild);

    yield* Deferred.await(entered);

    // The process-wide claims table, as every activation shares it.
    const holderOf = useProcessClaims((claims) =>
      claims.holderOf(reviewClaim(SEAL))
    ).pipe(Effect.provide(writerCapabilities));

    const held = yield* holderOf;

    assert.ok(held, "B holds the review");

    const after = yield* host
      .hook("execute.after", {
        agent: "directorate_liaison",
        id: CALL,
        metadata: { sessionID: CHILD, status: "completed" },
        result: {
          content: "done",
          metadata: { sessionID: CHILD, status: "completed" },
        },
        sessionID: LEAD,
        status: "completed",
        tool: "subagent",
      })
      .pipe(Effect.forkChild);

    // The hook's deadline is on the test clock, fixed as it starts (the clock moves only when the test moves it): it
    // still waits at 9 seconds (the busy review cannot answer), and has returned once the clock reaches 10. The real
    // time it may take to finish then is a bound for failing only.
    const yielding = slotMap("claims@1", "yielding");

    const handover = Effect.yieldNow.pipe(
      Effect.andThen(Effect.sync(() => yielding.has(reviewClaim(SEAL)))),
      Effect.repeat({ while: (requested) => !requested })
    );

    const observed = yield* Effect.raceFirst(
      Effect.raceFirst(
        Deferred.await(deadlineArmed).pipe(Effect.as("armed" as const)),
        handover.pipe(Effect.as("handover" as const))
      ),
      wallSleep(3000).pipe(Effect.as("fixture stalled" as const))
    );

    assert.notEqual(
      observed,
      "handover",
      "[F1] the origin lookup requested the other writer's claim"
    );
    assert.equal(
      observed,
      "armed",
      "fixture did not observe a posted-write deadline"
    );
    yield* TestClock.adjust("9 seconds");
    assert.equal(
      after.pollUnsafe(),
      undefined,
      "the after-hook still waits for the busy review at 9 seconds"
    );

    yield* TestClock.adjust("1 second");

    const returned = yield* Effect.raceFirst(
      Fiber.join(after).pipe(Effect.as(true)),
      wallSleep(5000).pipe(Effect.as(false))
    );

    assert.ok(
      returned,
      "the after-hook returned at its 10-second deadline of the test clock"
    );

    assert.deepEqual(
      yield* holderOf,
      held,
      "the hook took no writer: B still holds the review"
    );

    // B's command ends; the result A queued settles the launch in its turn.
    yield* Deferred.succeed(release, true);
    yield* Fiber.join(long);

    const handled = yield* Effect.raceFirst(
      Deferred.await(writeHandled),
      wallSleep(3000).pipe(Effect.as(false))
    );

    assert.ok(
      handled,
      "the posted result was handled once the review was free"
    );

    const saved = yield* returning.load(SEAL);
    assert.ok(
      saved.children.some(
        (run) => run.call === CALL && run.status === "completed"
      ),
      "the result settled the launch"
    );
    assert.equal(saved.description, "held by B");

    yield* returning.close;
    yield* holder.close;
  });

/**
 * The after-hook of a subagent result while activation B holds its review, busy, as activation A hears it. With
 * `evicted`, the process's launch hint for the call went first (4096 newer launches pushed it out): A then knows the call
 * by nothing, so the result is recorded on the session's review without the launched-for check, as for a launch made in
 * another server process, and still without bringing a review up, claiming one, or scanning the store.
 */
const heldElsewhere = (evicted: boolean) =>
  runPromise(
    Effect.gen(function* origin() {
      const tracer = yield* Effect.tracer;
      const scans: string[] = [];

      const watched = Tracer.make({
        context: tracer.context,
        span(options) {
          if (STORE_SCANS.has(options.name)) {
            scans.push(options.name);
          }

          return tracer.span(options);
        },
      });

      return yield* returnedWhileHeld(evicted).pipe(
        Effect.provideService(Tracer.Tracer, watched),
        Effect.tap(() =>
          Effect.sync(() => {
            assert.deepEqual(scans, [], "no scan of the store");
          })
        )
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
    )
  );

test("a subagent result returned while another activation holds its review, busy, comes back within 10 seconds: that activation keeps the writer, and the result settles the launch once the review is free", () =>
  heldElsewhere(false));

test("a subagent result whose launch hint was evicted takes the same way: back within 10 seconds, no writer taken, no scan of the store, and the result recorded on the session's review", () =>
  heldElsewhere(true));
