// The subagent tool's after-hook finds the review a call was launched for without bringing any review up or claiming
// it (plan §2.3: a hook waits at most 10 seconds; R6: a lookup never takes a writer): while another activation of the
// process holds the review, busy, the hook returns at its deadline and that activation keeps the writer. The result the
// hook carries is the activation's, queued on the review, and settles the launch once the review is free.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { DateTime, Deferred, Effect, Fiber, FileSystem, Layer } from "effect";
import { TestClock } from "effect/testing";

import { Dispatch } from "../src/feature/dispatch/lifecycle.ts";
import { Ledger } from "../src/feature/ledger/entry.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import { Claims, reviewClaim } from "../src/platform/platform.ts";
import { Seal } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { BackgroundWrite, openReview, Sessions } from "../src/seal/seal.ts";
import {
  loadPlugin,
  makeHost,
  newSession,
} from "./dispatch-property-support.ts";
import { bareSeal } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const STARTED = DateTime.toEpochMillis(
  DateTime.makeUnsafe("2026-10-12T10:00:00.000Z")
);

const LEAD = SessionIdSchema.make("ses_origin-lead");
const CHILD = SessionIdSchema.make("ses_origin-child");
const CALL = CallIdSchema.make("call-origin");
const SEAL = SealIdSchema.make("directorate-20261012100000-0a1b2c");

/** Waits, in real time, until `check` holds. */
const eventually = (check: Effect.Effect<boolean>) =>
  Effect.gen(function* poll() {
    for (let tries = 0; tries < 400; tries += 1) {
      if (yield* check) {
        return true;
      }

      yield* Effect.promise(() => delay(5));
    }

    return false;
  });

test("a subagent result returned while another activation holds its review, busy, comes back within 10 seconds: that activation keeps the writer, and the result settles the launch once the review is free", () =>
  runPromise(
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
        Sessions.use((sessions) => sessions.launch(CALL, SEAL, LEAD))
      );

      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      const long = yield* holder
        .provide(
          Sessions.use((sessions) =>
            sessions.mutate(SEAL, BackgroundWrite.make({}), ({ seal }) =>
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
      const holderOf = Claims.use((claims) =>
        claims.holderOf(reviewClaim(SEAL))
      ).pipe(Effect.provide(Claims.layer));

      const held = yield* holderOf;

      assert.ok(held, "B holds the review");

      const returning = yield* loadPlugin(host, stateDir);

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

      // The hook's deadline is on the test clock: it has returned once 10 seconds have passed, never later.
      for (let second = 0; second < 10 && !after.pollUnsafe(); second += 1) {
        yield* Effect.promise(() => delay(30));
        yield* TestClock.adjust("1 second");
      }

      yield* Effect.raceFirst(
        Fiber.join(after),
        Effect.promise(() => delay(1000)).pipe(
          Effect.andThen(
            Effect.sync(() =>
              assert.fail(
                "the after-hook was still waiting 10 seconds into its deadline"
              )
            )
          )
        )
      );

      assert.deepEqual(
        yield* holderOf,
        held,
        "the hook took no writer: B still holds the review"
      );

      // B's command ends; the result A queued settles the launch in its turn.
      yield* Deferred.succeed(release, true);
      yield* Fiber.join(long);

      assert.ok(
        yield* eventually(
          returning.load(SEAL).pipe(
            Effect.map((seal) =>
              seal.children.some(
                (run) => run.call === CALL && run.status === "completed"
              )
            ),
            Effect.orElseSucceed(() => false)
          )
        ),
        "the result settled the launch"
      );
      assert.equal((yield* returning.load(SEAL)).description, "held by B");

      yield* returning.close;
      yield* holder.close;
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(TestClock.layer(), NodeFileSystem.layer))
    )
  ));
