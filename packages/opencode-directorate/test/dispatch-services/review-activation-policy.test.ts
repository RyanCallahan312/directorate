import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { afterEach, test } from "node:test";

import { Deferred, Effect, Fiber, FileSystem, Layer, Result } from "effect";
import { TestClock } from "effect/testing";

import { SessionIdSchema } from "../../src/platform/host-id.ts";
import {
  GitCommands,
  Host,
  Mailroom,
  MailroomClosed,
  SessionHints,
  WriterStopped,
  WriterCarryover,
  nodeLayer,
  reviewClaim,
} from "../../src/platform/platform.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { reviewArming } from "../../src/workflow/review/effect/arming.ts";
import {
  bootReviews,
  reconcileGap,
  reviewHome,
  reviewNotices,
} from "../../src/workflow/review/reconciliation.ts";
import { bareSeal } from "../fixtures.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";
import { writerCapabilities } from "../process-claims.ts";

afterEach(verifyLogs);

const idOf = (n: number) =>
  SealIdSchema.make(
    `directorate-20260101000000-${n.toString(16).padStart(6, "0")}`
  );

test("each activation falls back to its build time until armed and keeps its first arm time", () =>
  runPromise(
    Effect.gen(function* firstArm() {
      yield* TestClock.setTime(100);
      const live = yield* reviewArming(true);
      const manual = yield* reviewArming(false);

      yield* TestClock.setTime(200);
      assert.deepEqual(
        [yield* live.armed, yield* live.sample, live.loadedAt()],
        [true, 100, 100]
      );
      assert.deepEqual(
        [yield* manual.armed, yield* manual.sample, manual.loadedAt()],
        [false, 100, 100]
      );

      yield* manual.arm(EpochMillis.make(200));
      yield* manual.arm(EpochMillis.make(300));
      yield* live.arm(EpochMillis.make(300));
      assert.deepEqual(
        [yield* manual.armed, yield* manual.sample, manual.loadedAt()],
        [true, 200, 200]
      );
      assert.deepEqual([yield* live.sample, live.loadedAt()], [100, 100]);
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("home uses host or native Git root and memoizes success, absence, and warned failure per activation", () =>
  runPromise(
    Effect.gen(function* matchingHome() {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitCommands;
      const root = yield* fs.makeTempDirectoryScoped();
      const repo = yield* fs.realPath(root);
      const here = `${repo}/nested`;
      const missing = `${repo}/missing`;
      const elsewhere = "/not-this-location";
      const local = bareSeal({ host: here, repo: elsewhere });
      const sibling = bareSeal({ host: elsewhere, repo });
      const foreign = bareSeal({ host: elsewhere, repo: here });

      yield* fs.makeDirectory(here);

      let lookups = 0;

      const at = (directory: string) =>
        reviewHome.pipe(
          // SAFETY: reviewHome reads only the Host's location.directory.
          Effect.provideService(Host, {
            location: { directory },
          } as Host["Service"]),
          Effect.provideService(GitCommands, {
            ...git,
            rootOption: (dir) =>
              Effect.sync(() => {
                lookups += 1;
              }).pipe(Effect.andThen(git.rootOption(dir))),
          })
        );

      const noRepo = yield* at(here);
      assert.equal(lookups, 0, "building the activation does not run Git");
      const first = yield* noRepo.isHome;
      assert.deepEqual(
        [first(local), first(sibling), first(foreign)],
        [true, false, false]
      );

      yield* Effect.sync(() => execFileSync("git", ["init", "-q", repo]));
      const next = yield* at(here);

      const [afterInit, inRepo, again] = yield* Effect.all(
        [noRepo.isHome, next.isHome, next.isHome],
        { concurrency: 3 }
      );

      assert.equal(
        afterInit(sibling),
        false,
        "the old activation keeps its absent repo"
      );
      assert.deepEqual(
        [inRepo(local), inRepo(sibling), inRepo(foreign), again(sibling)],
        [true, true, false, true]
      );

      expectWarnings(
        /cannot find the repository of .*\/missing; this instance recovers only its own reviews.*git rev-parse failed/su
      );
      const failed = yield* at(missing);
      const failedFirst = yield* failed.isHome;
      yield* fs.makeDirectory(missing);
      const failedAgain = yield* failed.isHome;
      const atMissing = bareSeal({ host: missing, repo: elsewhere });
      assert.deepEqual(
        [failedFirst(atMissing), failedFirst(sibling), failedAgain(sibling)],
        [true, false, false]
      );
      assert.equal(lookups, 3, "only one actual Git lookup per activation");
    }).pipe(
      Effect.scoped,
      Effect.provide(GitCommands.layer.pipe(Layer.provideMerge(nodeLayer)))
    )
  ));

test("boot reads open then owed, rebuilds open hints before adoption, and finishes other adoptions before retrying a refusal", () =>
  runPromise(
    Effect.gen(function* bootOrder() {
      const hints = yield* SessionHints;
      const owner = SessionIdSchema.make("ses_boot-order");
      const freshOwner = SessionIdSchema.make("ses_boot-order-fresh");
      const reportedOwner = SessionIdSchema.make("ses_boot-order-reported");
      const existing = idOf(9);
      const open = bareSeal({ id: idOf(1), ownerSession: owner });
      const fresh = bareSeal({ id: idOf(6), ownerSession: freshOwner });

      const owed = bareSeal({
        id: idOf(2),
        ownerSession: reportedOwner,
        reportedAt: open.createdAt,
      });

      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      const observed: string[] = [];
      let firstPass = true;

      const boot = bootReviews(
        Effect.sync(() => {
          observed.push("open");

          return [open, fresh];
        }),
        Effect.sync(() => {
          observed.push("owed");

          return [owed];
        }),
        hints,
        (id) =>
          Effect.gen(function* adoption() {
            assert.equal(yield* hints.sealHint(owner), existing);
            assert.equal(
              yield* hints.sealHint(freshOwner),
              fresh.id,
              "all open hints exist before any writer starts"
            );
            assert.deepEqual(observed.slice(0, 2), ["open", "owed"]);

            if (firstPass && id === open.id) {
              yield* Deferred.succeed(entered, true);
              yield* Deferred.await(release);

              return yield* new MailroomClosed({ key: id });
            }

            if (firstPass && id === fresh.id) {
              return yield* new WriterStopped({ key: id });
            }

            observed.push(id);
          })
      );

      expectWarnings(/could not adopt review .*WriterStopped/u);
      yield* hints.hintSeal(owner, existing);
      yield* Effect.addFinalizer(() => hints.dropSealHint(owner, existing));
      yield* Effect.addFinalizer(() =>
        hints.dropSealHint(freshOwner, fresh.id)
      );
      const fiber = yield* boot.pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(entered);
      assert.equal(
        fiber.pollUnsafe(),
        undefined,
        "boot still owns the other adoption"
      );
      yield* Deferred.succeed(release, true);
      const first = yield* Fiber.join(fiber);
      assert.ok(Result.isFailure(first));
      assert.equal(first.failure.key, "this Location's reviews");
      assert.deepEqual(observed, ["open", "owed", owed.id]);
      assert.equal(yield* hints.sealHint(reportedOwner), undefined);

      observed.length = 0;
      firstPass = false;
      yield* boot;
      assert.deepEqual(observed.slice(0, 2), ["open", "owed"]);
      assert.deepEqual(observed.slice(2).toSorted(), [
        open.id,
        owed.id,
        fresh.id,
      ]);
    }).pipe(Effect.scoped, Effect.provide(SessionHints.layer))
  ));

test("gap reads local keys before home, delivers once per key, and owes a miss before the detached tell", () =>
  runPromise(
    Effect.gen(function* gapDelivery() {
      const mailroom = yield* Mailroom;
      const carryover = yield* WriterCarryover;
      const local = idOf(3);
      const missed = idOf(4);
      const localOnly = idOf(5);
      const calls: SealId[] = [];
      const reads: string[] = [];
      const told = yield* Deferred.make<boolean>();
      const release = yield* Deferred.make<true>();
      yield* Effect.addFinalizer(() =>
        carryover.takeReconcile(reviewClaim(missed))
      );

      const { reconcile } = reviewNotices(
        mailroom,
        carryover,
        (id) =>
          Effect.sync(() => {
            calls.push(id);

            return id !== missed;
          }),
        (id) =>
          Effect.gen(function* delivery() {
            assert.equal(id, missed);
            const owed = yield* carryover.takeReconcile(reviewClaim(id));
            yield* Deferred.succeed(told, owed);
            yield* Deferred.await(release);
          })
      );

      yield* reconcileGap(
        Effect.sync(() => {
          reads.push("keys");

          return [local, localOnly];
        }),
        Effect.sync(() => {
          reads.push("home");

          return [bareSeal({ id: local }), bareSeal({ id: missed })];
        }),
        reconcile
      );
      assert.deepEqual(reads, ["keys", "home"]);
      assert.deepEqual(calls.toSorted(), [local, missed, localOnly]);
      assert.equal(
        yield* Deferred.await(told),
        true,
        "owed before the tell could run"
      );
      assert.equal(yield* carryover.takeReconcile(reviewClaim(local)), false);
      yield* Deferred.succeed(release, true);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Mailroom.layer.pipe(Layer.provideMerge(writerCapabilities))
      )
    )
  ));
