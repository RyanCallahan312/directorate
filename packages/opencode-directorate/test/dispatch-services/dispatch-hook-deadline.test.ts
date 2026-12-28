import { afterEach, test } from "bun:test";
// The host's subagent hooks wait at most HOOK_DEADLINE (10 seconds) for a review busy with a long command, and what they
// carry is not lost: the launch registered late is recorded as the child runs, and the child is linked to it.
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  Struct,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Result,
} from "effect";
import { TestClock } from "effect/testing";

import { Ledger } from "../../src/ledger/entry.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { Seal } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import {
  BackgroundWrite,
  openReview,
  ReviewDoor,
} from "../../src/seal/seal.ts";
import {
  loadPlugin,
  makeHost,
  newSession,
} from "../dispatch-property-support.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";
import { wallSleep } from "../wall-sleep.ts";

afterEach(verifyLogs);

const STARTED = DateTime.toEpochMillis(
  DateTime.makeUnsafe("2026-10-11T10:00:00.000Z")
);

const LEAD = SessionIdSchema.make("ses_deadline-lead");
const CHILD = SessionIdSchema.make("ses_deadline-child");
const SEAL = SealIdSchema.make("directorate-20261011100000-dead11");

/** Lets every fiber the last step woke run as far as it can, without moving any clock. */
const flush = Effect.yieldNow.pipe(Effect.repeat({ times: 200 }));

test("a launch hook returns within 10 seconds while the review is busy, and the launch and its child are still recorded", async () => {
  await runPromise(
    Effect.gen(function* deadline() {
      yield* TestClock.setTime(STARTED);
      const fs = yield* FileSystem.FileSystem;

      const stateDir = yield* fs.makeTempDirectoryScoped({
        prefix: "directorate-hook-deadline-",
      });

      const host = yield* makeHost;
      host.sessions.set(LEAD, newSession("directorate_liaison"));
      host.sessions.set(CHILD, newSession("directorate_auditor", LEAD));

      const plugin = yield* loadPlugin(host, stateDir);

      yield* openReview(
        SEAL,
        Effect.succeed({
          ledger: Ledger.make({ entries: [], notes: [] }),
          out: undefined,
          seal: bareSeal({
            budgetMinutes: 60,
            createdAt: DateTime.makeUnsafe(STARTED),
            deadline: DateTime.makeUnsafe(STARTED + 60 * 60_000),
            id: SEAL,
            ownerSession: LEAD,
          }),
        })
      ).pipe(plugin.provide);
      yield* plugin.record(LEAD, SEAL);

      // A long command holds the review until it commits the new description.
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      // However the test ends, the long command is let go before the plugin closes (closing waits for it).
      yield* Effect.addFinalizer(() => Deferred.succeed(release, true));

      const long = yield* plugin
        .provide(
          ReviewDoor.use((door) =>
            door.mutate(SEAL, BackgroundWrite.make({}), ({ seal }) =>
              Deferred.succeed(entered, true).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as({
                  out: undefined,
                  seal: Seal.make(
                    Struct.assign(seal, {
                      description: "after the long command",
                    })
                  ),
                })
              )
            )
          )
        )
        .pipe(Effect.forkChild);

      yield* Deferred.await(entered);

      // The launch hook waits behind it, then gives up at the hook deadline on the test clock and lets the launch go.
      const launch = {
        agent: "directorate_liaison",
        id: "c1",
        input: {
          agent: "directorate_auditor",
          description: "probe",
          prompt: "lens: correctness\nq",
        },
        sessionID: LEAD,
        tool: "subagent",
      };

      // The Liaison's hint names the review, whose actor runs here: everything the hook does before it waits is in
      // memory, so letting the plugin's fibers run (`flush`) brings it to its wait without any real time passing.
      yield* useProcessClaims((claims) => claims.hintSeal(LEAD, SEAL)).pipe(
        Effect.provide(writerCapabilities)
      );

      const hooked = yield* host
        .hook("execute.before", launch)
        .pipe(Effect.forkChild);

      const verification = yield* host
        .hook("execute.before", {
          ...launch,
          id: "verification",
          input: { agent: "directorate_compliance", prompt: "entries: [F1]" },
        })
        .pipe(Effect.result, Effect.forkChild);

      yield* flush;
      assert.equal(hooked.pollUnsafe(), undefined, "still waiting at 0 s");

      yield* TestClock.adjust("9 seconds");
      yield* flush;
      assert.equal(
        hooked.pollUnsafe(),
        undefined,
        "still waiting for the busy review at 9 s"
      );

      yield* TestClock.adjust("1 second");
      yield* flush;
      assert.notEqual(
        hooked.pollUnsafe(),
        undefined,
        "the hook returned at its 10-second deadline of the test clock"
      );
      yield* Fiber.join(hooked);
      const verificationResult = yield* Fiber.join(verification);
      assert.ok(Result.isFailure(verificationResult));
      assert.match(
        String(verificationResult.failure),
        /Could not confirm verification call verification/u
      );

      // Titled as the registration still queued will record it, so the child links to it; no seat model was assigned.
      assert.equal(launch.input.description, "probe · c1");
      assert.equal("model" in launch.input, false);

      // The long command ends; the launch it held back commits in its turn, recorded as the child runs.
      yield* Deferred.succeed(release, true);
      yield* Fiber.join(long);

      // A no-op command queues behind the hook's posted write, so its reply lets us read the committed launch.
      const registered = plugin
        .provide(
          ReviewDoor.use((door) =>
            door.mutate(SEAL, BackgroundWrite.make({}), () =>
              Effect.succeed({ out: undefined })
            )
          )
        )
        .pipe(
          Effect.andThen(plugin.load(SEAL)),
          Effect.map((seal) =>
            seal.children.some(
              (run) => run.call === "c1" && run.status === "launching"
            )
          ),
          Effect.orElseSucceed(() => false)
        );

      assert.ok(
        yield* Effect.raceFirst(
          registered,
          wallSleep(1000).pipe(Effect.as(false))
        ),
        "the launch was registered after the hook gave up"
      );

      // The child the host created under the input it sent is linked to the launch.
      yield* host.emit("session.created", {
        agent: "directorate_auditor",
        parentID: LEAD,
        sessionID: CHILD,
        title: launch.input.description,
      });

      const seal = yield* plugin.load(SEAL);
      const run = seal.children.find((r) => r.call === "c1");

      assert.deepEqual(
        seal.children.map((child) => child.call),
        ["c1"],
        "the timed-out verification leaves no orphan launch"
      );
      assert.equal(run?.status, "running");
      assert.equal(run?.session, CHILD);
      assert.equal(seal.description, "after the long command");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
    )
  );
});
