// directorate_report and directorate_refresh are commands to the review's actor, which runs each in its own busy state
// (`filing`, `refreshing`) over a real repository: a gate that holds commits the gaps it remembered and leaves the review
// open, a filing that passes publishes the report and closes it, a refresh re-pins the moved target, and a refresh its
// caller cancels before the commit commits nothing.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import type { Plugin } from "@opencode/plugin/effect";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Stream } from "effect";
import type { Scope } from "effect";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";

import { platformLayer } from "../../src/composition.ts";
import { Actor } from "../../src/feature/agents/agent.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { Host } from "../../src/platform/platform.ts";
import { Records, ReportPublication } from "../../src/records/records.ts";
import { ToolCall } from "../../src/seal/door.ts";
import { ReviewDoor, ReviewObservation } from "../../src/seal/seal.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { ReviewCapture } from "../../src/workflow/review/capture.ts";
import { ReviewDoorRefresh } from "../../src/workflow/review/filing-channels.ts";
import { prepareFreshCapture } from "../../src/workflow/review/lifecycle.ts";
import { orTestEnd, repo, stateConfig } from "../harness.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const LEAD = SessionIdSchema.make("ses_filing-lead");

const owner = Actor.make({ agent: "directorate_liaison", session: LEAD });

/** The host as far as sealing, filing, and refreshing reach it: its Location, and the session domain they read. */
const makeHost = (directory: string) =>
  // SAFETY: sealing, filing, and refreshing touch only the Location and the session domain below in these tests.
  Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          agent: "directorate_liaison",
          id: sessionID,
          location: { directory },
          time: {},
        }),
      instructions: {
        entry: {
          list: () => Effect.succeed([]),
          put: () => Effect.void,
          remove: () => Effect.void,
        },
      },
      interrupt: () => Effect.void,
      synthetic: () => Effect.void,
    },
  });

/** Node's process spawner, over Node's filesystem and paths. */
const spawner = NodeChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
);

/** A process spawner that, once armed, holds the next command it is asked to run (a refresh's git) until released. */
const holdingCommands = () => {
  let armed = false;
  const entered = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();

  const layer = Layer.effect(
    ChildProcessSpawner,
    Effect.map(Effect.service(ChildProcessSpawner), (real) =>
      Spawner.make((command) =>
        armed
          ? Effect.sync(() => {
              armed = false;
            }).pipe(
              Effect.andThen(Deferred.succeed(entered, true)),
              Effect.andThen(orTestEnd(Deferred.await(release))),
              Effect.andThen(real.spawn(command))
            )
          : real.spawn(command)
      )
    )
  ).pipe(Layer.provide(spawner));

  return {
    arm: () => {
      armed = true;
    },
    entered: Deferred.await(entered),
    layer,
    release: Deferred.succeed(release, true),
  };
};

/** The bureau over a fake host in `dir` and the harness's temporary state root, never the user's. */
const bureauIn = (
  dir: string,
  commands: Layer.Layer<ChildProcessSpawner> = spawner
) =>
  reviewLayer.pipe(
    Layer.provideMerge(Layer.succeed(Host, makeHost(dir))),
    Layer.provideMerge(platformLayer),
    Layer.provide(stateConfig),
    Layer.provide(commands)
  );

/** Seals the repository's local changes for the Liaison, captured and committed by the new review's own actor. */
const sealed = (dir: string) =>
  Effect.gen(function* seal() {
    const capture = yield* ReviewCapture;

    const fresh = yield* prepareFreshCapture({
      mode: "default",
      owner,
      repo: dir,
      target: { kind: "local" },
    });

    return yield* capture.capture(fresh.id, fresh.attempt);
  });

/** Every state path the review's actor passes through from now on, as it runs here. */
const traced = (
  sealId: Parameters<ReviewObservation["Service"]["states"]>[0]
) =>
  Effect.gen(function* trace() {
    const observation = yield* ReviewObservation;
    const seen: string[] = [];

    yield* Stream.runForEach(observation.states(sealId), (now) =>
      Effect.sync(() => seen.push(...now))
    ).pipe(Effect.forkScoped);

    return seen;
  });

/** Whether a state path is the review's work region busy with a command: anything but `idle`. */
const isWorking = (at: string) =>
  at.startsWith("open.work.") && at !== "open.work.idle";

/**
 * The first busy state of the review's work region in `seen` at or after `from`: the state a command sent then ran in.
 * It waits in real time, two seconds at most, for the command to be taken.
 */
const firstWork = (seen: readonly string[], from: number, tries = 400) =>
  Effect.gen(function* taken(): Effect.fn.Return<string | undefined> {
    const found = seen.slice(from).find(isWorking);

    if (found !== undefined || tries === 0) {
      return found;
    }

    yield* Effect.promise(() => delay(5));

    return yield* firstWork(seen, from, tries - 1);
  });

/**
 * Runs `body` with `layer` on a test clock that stands still while it runs. If it fails, the clock is stepped while the
 * layer closes: a command the failure left in flight is bounded by the close's 30-second cap, which then passes on the
 * test clock in a moment instead of on the wall clock.
 */
const closingOnTestClock =
  <ROut, E2>(layer: Layer.Layer<ROut, E2>) =>
  <A, E>(body: Effect.Effect<A, E, ROut | Scope.Scope>) =>
    Effect.gen(function* onTestClock() {
      yield* TestClock.setTime(Date.now());

      return yield* body.pipe(
        Effect.onError(() =>
          Effect.forkScoped(
            Effect.forever(
              Effect.promise(() => delay(5)).pipe(
                Effect.andThen(TestClock.adjust("1 second"))
              )
            )
          )
        ),
        Effect.provide(layer)
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()));

const reportCall = ToolCall.make({
  actor: owner,
  callers: "owner",
  lockdown: "exempt",
  reported: "shown",
  tool: "directorate_report",
});

const refreshCall = ToolCall.make({
  actor: owner,
  callers: "owner",
  tool: "directorate_refresh",
});

test("directorate_report runs in the review's `filing` state: a gate that holds leaves it open, a filing that passes closes it", () => {
  const dir = repo();

  return runPromise(
    Effect.gen(function* filing() {
      const door = yield* ReviewDoor;
      const store = yield* Records;
      const seal = yield* sealed(dir);
      const seen = yield* traced(seal.id);

      // Unread regions: the first report holds, remembering the gap, and the review stays open.
      const held = yield* Effect.exit(door.report(seal.id, reportCall, {}));

      assert.ok(Exit.isFailure(held), "the gate held");
      assert.match(String(Exit.isFailure(held) && held.cause), /ProtocolHold/u);
      assert.ok(seen.includes("open.work.filing"), "it ran in `filing`");
      assert.equal((yield* store.load(seal.id)).reportedAt, undefined);

      // Calling again proceeds past the remembered gap: the report is published and the review closes.
      const approach = "Fits.";
      const md = yield* door.report(seal.id, reportCall, { approach });

      assert.match(md, /Directorate Directive/u);
      const filed = yield* store.load(seal.id);
      assert.notEqual(filed.reportedAt, undefined);
      assert.ok(filed.directive);
      assert.equal(md, yield* (yield* ReportPublication).readReport(seal.id));
      assert.equal(
        md,
        filed.directive.markdown({
          approach,
          ledger: yield* store.loadLedger(seal.id),
          seal: filed,
        }),
        "the Markdown renders the assessment stored on the filed seal"
      );
      assert.ok(
        seen.some((at) => at.startsWith("closing")),
        "the filed review went on to `closing`"
      );

      // A reported review shows its saved report, read-only, from `closing`.
      assert.equal(yield* door.report(seal.id, reportCall, {}), md);
    }).pipe(Effect.provide(bureauIn(dir)), Effect.scoped)
  );
});

test("directorate_report and an unattended filing are each taken straight into the review's `filing` state, never run as a generic door job", () => {
  const dir = repo();

  return runPromise(
    Effect.gen(function* filingFirst() {
      const door = yield* ReviewDoor;
      const store = yield* Records;
      const seal = yield* sealed(dir);
      const seen = yield* traced(seal.id);

      // The first busy state the report puts the review in is `filing`; a door job's `transacting` would be first instead.
      const reportFrom = seen.length;

      const report = yield* Effect.exit(
        door.report(seal.id, reportCall, {})
      ).pipe(Effect.forkChild);

      assert.equal(
        yield* firstWork(seen, reportFrom),
        "open.work.filing",
        "directorate_report ran in `filing`"
      );

      const held = yield* Fiber.join(report);

      assert.ok(Exit.isFailure(held), "the gate held");
      assert.match(String(Exit.isFailure(held) && held.cause), /ProtocolHold/u);

      // So does an unattended filing: the review is abandoned for a new one by its owner.
      const autoFrom = seen.length;

      const unattended = yield* door
        .autoReport(seal.id, "replaced by a new review", LEAD)
        .pipe(Effect.forkChild);

      assert.equal(
        yield* firstWork(seen, autoFrom),
        "open.work.filing",
        "the unattended filing ran in `filing`"
      );

      yield* Fiber.join(unattended);
      assert.notEqual((yield* store.load(seal.id)).reportedAt, undefined);
    }).pipe(closingOnTestClock(bureauIn(dir)))
  );
});

test("directorate_refresh runs in the review's `refreshing` state and re-pins the moved target once", () => {
  const dir = repo();

  return runPromise(
    Effect.gen(function* refreshing() {
      const door = yield* ReviewDoorRefresh;
      const store = yield* Records;
      const seal = yield* sealed(dir);
      const seen = yield* traced(seal.id);

      writeFileSync(path.join(dir, "src/b.ts"), "export const b = 3\n");

      // Run in its own state, not as a generic door job: its answer comes from `refreshing`, or not at all.
      const answered = yield* door
        .refresh(seal.id, refreshCall)
        .pipe(Effect.timeoutOption("10 seconds"));

      assert.ok(
        seen.includes("open.work.refreshing"),
        "it ran in `refreshing`"
      );
      assert.ok(Option.isSome(answered), "and `refreshing` answered it");
      assert.match(answered.value.content, /Re-contained/u);
      assert.equal((yield* store.load(seal.id)).refreshes, 1);

      // Once only: a second refresh is refused, and nothing more is written.
      const again = yield* Effect.exit(door.refresh(seal.id, refreshCall));

      assert.ok(Exit.isFailure(again));
      assert.match(String(again), /already re-contained once/u);
    }).pipe(Effect.provide(bureauIn(dir)), Effect.scoped)
  );
});

test("a refresh its caller cancels before the commit commits nothing, and the review serves the next command", () => {
  const dir = repo();
  const commands = holdingCommands();

  return runPromise(
    Effect.gen(function* cancelled() {
      const door = yield* ReviewDoorRefresh;
      const store = yield* Records;
      const seal = yield* sealed(dir);
      const before = yield* store.load(seal.id);
      const seen = yield* traced(seal.id);

      writeFileSync(path.join(dir, "src/b.ts"), "export const b = 4\n");
      commands.arm();

      const refresh = yield* door
        .refresh(seal.id, refreshCall)
        .pipe(Effect.forkChild);

      // Held at its first git command, inside `refreshing`, before its commit.
      yield* commands.entered;
      assert.ok(seen.includes("open.work.refreshing"), "held in `refreshing`");

      yield* Fiber.interrupt(refresh);
      yield* commands.release;
      yield* Effect.promise(() => delay(50));

      const after = yield* store.load(seal.id);

      assert.equal(after.refreshes, before.refreshes, "nothing committed");
      assert.equal(after.fingerprint, before.fingerprint);

      // The review is back at idle and serves the next refresh, which re-pins the moved target.
      const { content } = yield* door.refresh(seal.id, refreshCall);

      assert.match(content, /Re-contained/u);
      assert.equal((yield* store.load(seal.id)).refreshes, 1);
    }).pipe(Effect.provide(bureauIn(dir, commands.layer)), Effect.scoped)
  );
});
