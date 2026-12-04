import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { Plugin } from "@opencode/plugin/effect";
import { ActorScope } from "@xstate/effect";
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schema,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";

import { platformLayer } from "../../src/composition.ts";
import { Dispatch } from "../../src/feature/dispatch/lifecycle.ts";
import { LedgerJson } from "../../src/feature/ledger/entry.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { Host } from "../../src/platform/platform.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { Records } from "../../src/records/records.ts";
import { SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import {
  BackgroundWrite,
  ReviewDoor,
  ReviewReconciliation,
} from "../../src/seal/seal.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { ReviewLoadTime } from "../../src/workflow/review/effect/arming.ts";
import {
  finish,
  makeHost,
  newSession,
  start,
} from "../dispatch-property-support.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, testSignal, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const A = SealIdSchema.make("directorate-20260101000000-aaaaaa");
const B = SealIdSchema.make("directorate-20260101000000-bbbbbb");
const CHILD = SessionIdSchema.make("ses_reconcile-child");
const T0 = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-01-01T00:00:00Z"));
const encodeSeal = Schema.encodeSync(SealJson);
const encodeLedger = Schema.encodeSync(LedgerJson);

const reconcile = (mismatch: boolean) =>
  Effect.gen(function* characterize() {
    yield* TestClock.setTime(T0 + 600);
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "reconcile-key-" });
    const fake = yield* makeHost;
    const child = newSession("directorate_auditor");
    start(child, T0 + 100, {
      at: T0 + 100,
      id: "msg_reconcile_start",
      kind: "input",
      text: "check the patch",
    });
    finish(child, T0 + 200, "succeeded", "msg_reconcile_idle");
    fake.sessions.set(CHILD, child);

    const running = (key: typeof A) =>
      Dispatch.make({
        agent: "directorate_auditor",
        call: CallIdSchema.make(`call-${key}`),
        prompt: `check ${key}`,
        session: CHILD,
        startedAt: DateTime.makeUnsafe(T0),
        status: "running",
      });

    const payload = (key: typeof A, id: typeof A, gen: number) =>
      bareSeal({
        children: [running(key)],
        createdAt: DateTime.makeUnsafe(T0 - 100),
        deadline: DateTime.makeUnsafe(T0 + 600_000),
        description: `payload from ${key}`,
        gen,
        halted: true,
        id,
      });

    const atA = payload(A, mismatch ? B : A, 1);
    const atB = payload(B, B, 2);
    const original = [encodeSeal(atA), encodeSeal(atB)];
    const target = mismatch ? B : A;

    const completed = encodeSeal(
      (mismatch ? atB : atA).withDispatches([
        Dispatch.make({
          ...running(target),
          endedAt: DateTime.makeUnsafe(T0 + 200),
          status: "completed",
        }),
      ])
    );

    const expected = mismatch
      ? [original[0], completed]
      : [completed, original[1]];

    const sealPath = (key: typeof A) => `${dir}/${key}/seal.json`;

    // Read both files in the admitted callback, without yielding to another command between admission and observation.
    const bytes = () => [
      readFileSync(sealPath(A), "utf-8"),
      readFileSync(sealPath(B), "utf-8"),
    ];

    // Seed the mismatch as raw bytes, not as a write through the door.
    for (const [key, seal] of [
      [A, atA],
      [B, atB],
    ] as const) {
      yield* fs.makeDirectory(`${dir}/${key}`);
      yield* fs.writeFileString(sealPath(key), encodeSeal(seal));
      yield* fs.writeFileString(
        `${dir}/${key}/ledger.json`,
        encodeLedger(emptyLedger)
      );
    }

    const reading = yield* Deferred.make<true>();
    const releaseEvidence = yield* Deferred.make<true>();
    const bHeld = yield* Deferred.make<true>();
    const releaseB = yield* Deferred.make<true>();
    const reads: string[] = [];
    let entered = false;
    let finalized = false;
    let finalizedAtAdmission = false;
    let finalizedAtCompletion = false;
    let readActorScope: Scope.Scope | undefined;
    let distinctReadScope = false;
    let sameActorScope = false;

    const base: Plugin.Context = fake.host;

    const host: Plugin.Context = {
      ...base,
      session: {
        ...base.session,
        context: (request) =>
          Effect.gen(function* history() {
            if (request.sessionID === CHILD) {
              reads.push("history");

              if (mismatch && reads.length === 1) {
                const scope = yield* Effect.serviceOption(Scope.Scope);
                const actorScope = yield* Effect.serviceOption(ActorScope);

                if (Option.isSome(scope)) {
                  if (Option.isSome(actorScope)) {
                    readActorScope = actorScope.value;
                    distinctReadScope = scope.value !== actorScope.value;
                  }

                  yield* Scope.addFinalizer(
                    scope.value,
                    Effect.sync(() => {
                      finalized = true;
                    })
                  );
                }
              }
            }

            const messages = yield* base.session.context(request);

            if (
              request.sessionID === CHILD &&
              (yield* Deferred.succeed(reading, true))
            ) {
              yield* Deferred.await(releaseEvidence);
            }

            return messages;
          }),
        get: (request) =>
          Effect.suspend(() => {
            if (request.sessionID === CHILD) {
              reads.push("info");
            }

            return base.session.get(request);
          }),
        wait: (request) =>
          Effect.suspend(() => {
            if (request.sessionID === CHILD) {
              reads.push("wait");
            }

            return base.session.wait(request);
          }),
      },
    };

    yield* Effect.gen(function* schedule() {
      const store = yield* Records;
      const recovery = yield* ReviewReconciliation;
      const arming = yield* ReviewLoadTime;
      const sessions = yield* ReviewDoor;

      assert.equal(encodeSeal(yield* store.load(A)), original[0]);
      assert.equal(encodeSeal((yield* store.open(A)).seal), original[0]);

      const blocker = yield* Effect.forkChild(
        sessions.mutate(B, BackgroundWrite.make({}), ({ seal }) =>
          Effect.gen(function* holdB() {
            assert.equal(encodeSeal(seal), original[1]);
            yield* Deferred.succeed(bHeld, true);
            yield* Deferred.await(releaseB);

            return { out: seal.description };
          })
        )
      );

      yield* Deferred.await(bHeld);
      yield* arming.arm(EpochMillis.make(T0 + 600));

      const adoption = yield* Effect.forkChild(recovery.hydrateReview(A));
      yield* Deferred.await(reading);

      const competing = yield* Effect.forkChild(
        sessions.mutate(A, BackgroundWrite.make({}), ({ seal }) =>
          Effect.gen(function* competingCommand() {
            entered = true;
            finalizedAtAdmission = finalized;
            const actorScope = yield* Effect.serviceOption(ActorScope);
            sameActorScope =
              Option.isSome(actorScope) && actorScope.value === readActorScope;
            assert.deepEqual(
              bytes(),
              expected,
              "A admits the competing command only after the authoritative record commits"
            );
            assert.equal(encodeSeal(seal), expected[0]);

            return { out: seal.description };
          })
        ),
        { startImmediately: true }
      );

      assert.equal(yield* Fiber.join(adoption), undefined);
      assert.equal(encodeSeal(yield* store.load(A)), original[0]);
      assert.deepEqual(bytes(), original);
      assert.equal(entered, false, "A has not admitted the competing command");
      assert.equal(finalized, false, "the first history read is still running");
      assert.equal(
        competing.pollUnsafe(),
        undefined,
        "A has not answered the competing caller"
      );
      assert.equal(
        blocker.pollUnsafe(),
        undefined,
        "B's holder has not returned"
      );

      yield* Deferred.succeed(releaseEvidence, true);

      if (mismatch) {
        yield* Deferred.succeed(releaseB, true);
        assert.equal(yield* Fiber.join(blocker), atB.description);
      }

      assert.equal(yield* Fiber.join(competing), atA.description);
      finalizedAtCompletion = finalized;
      assert.deepEqual(bytes(), expected);
      assert.deepEqual(
        reads,
        ["history", "info", "wait", "info", "history", "history", "info"],
        "reconciliation reads history before info both outside and inside the door"
      );

      if (!mismatch) {
        assert.equal(
          blocker.pollUnsafe(),
          undefined,
          "B is still held when A answers"
        );
        yield* Deferred.succeed(releaseB, true);
        assert.equal(yield* Fiber.join(blocker), atB.description);
        assert.deepEqual(bytes(), expected);
      }
    }).pipe(
      Effect.ensuring(
        Deferred.succeed(releaseEvidence, true).pipe(
          Effect.andThen(Deferred.succeed(releaseB, true))
        )
      ),
      Effect.provide(
        reviewLayer.pipe(
          Layer.provideMerge(Layer.succeed(Host, host)),
          Layer.provideMerge(platformLayer),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: dir })
            )
          )
        )
      )
    );

    if (mismatch) {
      assert.deepEqual(
        {
          afterWriterClose: finalized,
          atCommandAdmission: finalizedAtAdmission,
          atCommandCompletion: finalizedAtCompletion,
          distinctReadScope,
          sameActorScope,
        },
        {
          afterWriterClose: true,
          atCommandAdmission: true,
          atCommandCompletion: true,
          distinctReadScope: true,
          sameActorScope: true,
        }
      );
    }
  }).pipe(
    Effect.scoped,
    Effect.provide([NodeFileSystem.layer, TestClock.layer()])
  );

test(
  "same-key reconciliation and A's competing command finish while B stays held",
  { timeout: 5000 },
  () => runPromise(reconcile(false), { signal: testSignal() })
);

test(
  "A serves its competing command only after reconciling the record named by its stored ID",
  { timeout: 5000 },
  () => runPromise(reconcile(true), { signal: testSignal() })
);
