import { afterEach, test } from "bun:test";
// A Ship's plugin-storage write that OpenCode holds outlives the job that started it (the job stops waiting after its
// 10-second deadline), but never the ship's writer: the write runs on to its end, and the ship's claim, and with it the
// server lease, goes only once it has landed, past the job's deadline and past the close's 30-second cap alike.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { Effect, Exit, Fiber, Scope } from "effect";
import type { Duration } from "effect";
import { TestClock } from "effect/testing";

import { shipClaim } from "../../src/platform/claims.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { LEASE_FILE } from "../../src/records/lease/file.ts";
import { OutstandingWrites } from "../../src/workflow/ship/outstanding-writes.ts";
import { isolatedEnv } from "../env.ts";
import { leaseReleases } from "../globals.ts";
import {
  globalSettings,
  harness,
  repo,
  secondsToSettle,
  settled,
  state,
} from "../harness.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";
import { useProcessClaims, writerCapabilities } from "../process-claims.ts";

afterEach(verifyLogs);

/** Who holds the ship's writer in this process now, if anyone. */
const shipHolder = (session: string) =>
  runPromise(
    useProcessClaims((claims) =>
      claims.holderOf(shipClaim(SessionIdSchema.make(session)))
    ).pipe(Effect.provide(writerCapabilities))
  );

const leases = [
  path.join(state, LEASE_FILE),
  path.join(
    isolatedEnv(state, globalSettings).XDG_STATE_HOME,
    "opencode-directorate",
    LEASE_FILE
  ),
];

const session = SessionIdSchema.make("ses_tracker");

test("a completed registration cannot evict a replacement write bucket", () =>
  runPromise(
    Effect.gen(function* staleCompletion() {
      const tracker = yield* OutstandingWrites;
      const completeOld = yield* tracker.register(session);
      yield* completeOld();

      const completeCurrent = yield* tracker.register(session);
      yield* completeOld();

      const joining = yield* tracker
        .landed(session)
        .pipe(Effect.forkChild({ startImmediately: true }));

      const finishedEarly = joining.pollUnsafe() !== undefined;
      yield* completeCurrent();
      yield* Fiber.join(joining);
      assert.equal(
        finishedEarly,
        false,
        "the replacement write still owns the join"
      );
    }).pipe(Effect.provide(OutstandingWrites.layer))
  ));

test(
  "a plugin-storage write the host holds keeps the ship's claim and the server lease past the job's deadline and the close's cap, and both go once it lands",
  { timeout: 30_000 },
  () => {
    expectWarnings(
      /could not settle ship session execution[\s\S]*StorageUnanswered/u,
      /closing the mailroom took longer than 30 seconds/u
    );

    return runPromise(
      Effect.gen(function* landed() {
        yield* TestClock.setTime(Date.now());
        const context = yield* Effect.context<never>();

        const run = <A, E>(effect: Effect.Effect<A, E>) =>
          Effect.runPromiseWith(context)(effect);

        const adjust = (duration: Duration.Input) =>
          run(TestClock.adjust(duration));

        yield* Effect.promise(async () => {
          const h = await harness(repo(), "ship-landed", run);
          await settled(adjust);

          const lead = h.S("lead");

          await h.createSession("lead", "build");
          await h.ship("");
          await h.deliver();

          const writer = await shipHolder(lead);
          assert.ok(writer, "the ship runs here");

          // The host holds the ship's next write.
          const release = Promise.withResolvers<null>();
          const entered = Promise.withResolvers<null>();

          h.beforeSet(async (key) => {
            if (key === `ship:${lead}`) {
              entered.resolve(null);
              await release.promise;
            }
          });

          h.projectOutcome("failed");

          // The tap's share waits for the ship's answer at most a hook's deadline.
          const emitted = h.bus.emit({
            data: { error: { message: "the turn broke" }, sessionID: lead },
            type: "session.execution.failed",
          });

          assert.equal(
            await Promise.race([
              entered.promise.then(() => "held"),
              delay(5000, "not held", { ref: false }),
            ]),
            "held",
            "the write is held"
          );

          // The job stops waiting at its 10-second deadline; the write runs on.
          assert.equal(
            await secondsToSettle(emitted, adjust, 60),
            10,
            "the tap's share returned at the job's 10-second deadline, not before or after"
          );

          // Closing waits 30 seconds at most; the ship's writer stays, and so does the lease.
          const releases = leaseReleases();
          assert.equal(releases.length, leases.length, "both roots are held");
          const closing = run(Scope.close(h.scope, Exit.void));

          try {
            const closeSeconds = await secondsToSettle(closing, adjust, 60);

            assert.deepEqual(
              await shipHolder(lead),
              writer,
              "the ship's claim stays while its write is held"
            );
            assert.ok(
              leases.every((file) => existsSync(file)),
              "both leases stay while the ship's write is held"
            );
            assert.equal(
              closeSeconds,
              30,
              "closing returned at its 30-second cap, not before or after"
            );
          } finally {
            // Close can return early; join both lease vacates before the harness removes their directories.
            release.resolve(null);
            await Promise.all([closing, ...releases]);
          }

          assert.equal(await shipHolder(lead), undefined, "the claim went");
          assert.ok(
            leases.every((file) => !existsSync(file)),
            "both leases went"
          );
          h.beforeSet();
        });
      }).pipe(Effect.provide(TestClock.layer()))
    );
  }
);
