// The process-wide Claims table: exclusive claims, compare-and-release, fencing, the session hints, and (Phase 0 spike 6)
// two independently evaluated copies of the module sharing one table, handing a claim over from one copy to the other.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Deferred, Effect, Exit, Fiber, Option, Predicate, Ref } from "effect";

import { ActivationIdSchema } from "../src/platform/activation-id.ts";
import {
  bindingClaim,
  claimKey,
  ClaimResultSchema,
  reviewClaim,
  shipClaim,
} from "../src/platform/claims.ts";
import type * as ClaimsCopy from "../src/platform/claims.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { runPromise, verifyLogs } from "./logs.ts";
import {
  authorityFixture,
  useProcessClaims,
  writerCapabilities,
} from "./process-claims.ts";
import type { ProcessClaims } from "./process-claims.ts";

afterEach(verifyLogs);

type ClaimsModule = typeof ClaimsCopy;

/** A fresh evaluation of claims.ts, as a second module revision or a second plugin copy in the process loads it. */
const loadCopy = (copy: string): Promise<ClaimsModule> =>
  import(`../src/platform/claims.ts?copy=${copy}`);

let unique = 0;

/** A seal id no other test claims: the table is process-wide. */
const freshSeal = () =>
  SealIdSchema.make(
    `directorate-20260101000000-${(unique += 1).toString(16).padStart(6, "0")}`
  );

const freshSession = () => SessionIdSchema.make(`ses_claims-${(unique += 1)}`);

const noYield = () => Promise.resolve();

const activation = ActivationIdSchema.make;

const withClaims = <A, E>(
  body: (claims: ProcessClaims) => Effect.Effect<A, E>
) =>
  runPromise(useProcessClaims(body).pipe(Effect.provide(writerCapabilities)));

test("a claim is exclusive: another holder sees who holds it until the holder releases it, and only the holder can", () =>
  withClaims((claims) =>
    Effect.gen(function* exclusive() {
      const key = reviewClaim(freshSeal());

      assert.ok(
        ClaimResultSchema.guards.Granted(
          yield* claims.claim(key, "a#1", activation("epoch-a"), noYield)
        )
      );
      // Claiming again is idempotent for the holder.
      assert.ok(
        ClaimResultSchema.guards.Granted(
          yield* claims.claim(key, "a#1", activation("epoch-a"), noYield)
        )
      );

      const held = yield* claims.claim(
        key,
        "b#1",
        activation("epoch-b"),
        noYield
      );

      assert.ok(ClaimResultSchema.guards.HeldBy(held));
      assert.deepEqual([held.holder, held.epoch], ["a#1", "epoch-a"]);
      assert.equal((yield* claims.holderOf(key))?.holder, "a#1");

      assert.equal(yield* claims.release(key, "b#1"), false, "not the holder");
      assert.equal((yield* claims.holderOf(key))?.holder, "a#1");
      assert.equal(yield* claims.release(key, "a#1"), true);
      assert.equal(yield* claims.holderOf(key), undefined);

      assert.ok(
        ClaimResultSchema.guards.Granted(
          yield* claims.claim(key, "b#1", activation("epoch-b"), noYield)
        )
      );
      yield* claims.release(key, "b#1");
    })
  ));

test("claims are listed per family, and the claimed seals are the review claims' seal ids", () =>
  withClaims((claims) =>
    Effect.gen(function* listed() {
      const seal = freshSeal();
      const session = freshSession();
      const epoch = activation("epoch-l");
      yield* claims.claim(reviewClaim(seal), "h", epoch, noYield);
      yield* claims.claim(shipClaim(session), "h", epoch, noYield);
      yield* claims.claim(bindingClaim(session), "h", epoch, noYield);

      assert.ok((yield* claims.claimed("review")).includes(seal));
      assert.ok(!(yield* claims.claimed("review")).includes(session));
      assert.ok((yield* claims.claimed("ship")).includes(session));
      assert.ok((yield* claims.claimed("binding")).includes(session));
      assert.ok((yield* claims.claimedSeals).has(seal));
      assert.equal(claimKey("review", seal), reviewClaim(seal));

      yield* claims.releaseAll(epoch);
      assert.ok(!(yield* claims.claimedSeals).has(seal));
    })
  ));

test("a fenced epoch claims nothing new, and releasing all of its claims leaves other epochs' claims alone", () =>
  withClaims((claims) =>
    Effect.gen(function* fenced() {
      const mine = reviewClaim(freshSeal());
      const theirs = reviewClaim(freshSeal());
      const old = activation("epoch-old");
      const next = activation("epoch-new");
      yield* claims.claim(mine, "old#1", old, noYield);
      yield* claims.claim(theirs, "new#1", next, noYield);
      yield* claims.fence(old);

      assert.ok(
        ClaimResultSchema.guards.Fenced(
          yield* claims.claim(reviewClaim(freshSeal()), "old#2", old, noYield)
        )
      );
      // A fenced activation keeps what it holds until it releases it.
      assert.equal((yield* claims.holderOf(mine))?.holder, "old#1");
      assert.deepEqual(yield* claims.releaseAll(old), [mine]);
      assert.equal(yield* claims.holderOf(mine), undefined);
      assert.equal((yield* claims.holderOf(theirs))?.holder, "new#1");
      yield* claims.releaseAll(next);
    })
  ));

test("session hints are strings: a child's parent, as session.created named it", () =>
  withClaims((claims) =>
    Effect.gen(function* hints() {
      const session = freshSession();
      const parent = freshSession();

      assert.equal(yield* claims.parentHint(session), undefined);
      yield* claims.hintParent(session, parent);
      assert.equal(yield* claims.parentHint(session), parent);
    })
  ));

test("a seal hint is dropped only by the binding that names it: a newer review's hint on the session stays", () =>
  withClaims((claims) =>
    Effect.gen(function* sealHints() {
      const session = freshSession();
      const older = freshSeal();
      const newer = freshSeal();

      yield* claims.hintSeal(session, older);
      yield* claims.hintSeal(session, newer);

      // The older review's close drops its own hint: the session works on the newer review now, and that hint stays.
      yield* claims.dropSealHint(session, older);
      assert.equal(
        yield* claims.sealHint(session),
        newer,
        "the newer review's hint stays"
      );

      yield* claims.dropSealHint(session, newer);
      assert.equal(yield* claims.sealHint(session), undefined);
    })
  ));

test("session hints stay bounded: the oldest go past a few thousand, and a deleted session's parent goes", () =>
  withClaims((claims) =>
    Effect.gen(function* bounded() {
      const parent = freshSession();
      const first = freshSession();
      yield* claims.hintParent(first, parent);

      for (let n = 0; n < 4096; n += 1) {
        yield* claims.hintParent(freshSession(), parent);
      }

      assert.equal(yield* claims.parentHint(first), undefined, "the oldest");

      const deleted = freshSession();
      yield* claims.hintParent(deleted, parent);
      yield* claims.dropParentHint(deleted);
      assert.equal(yield* claims.parentHint(deleted), undefined);
    })
  ));

test("launch hints stay bounded: past 4096 the oldest goes, and its call's hook finds no hint", () =>
  withClaims((claims) =>
    Effect.gen(function* bounded() {
      const seal = freshSeal();
      const first = `call-claims-${(unique += 1)}`;
      yield* claims.hintLaunch(first, seal);

      const kept = Array.from(
        { length: 4096 },
        () => `call-claims-${(unique += 1)}`
      );

      for (const call of kept) {
        yield* claims.hintLaunch(call, seal);
      }

      assert.equal(
        yield* claims.takeLaunchHint(first),
        undefined,
        "the 4097th launch hint evicted the oldest"
      );

      for (const call of kept) {
        assert.equal(
          yield* claims.takeLaunchHint(call),
          seal,
          "the 4096 newer ones are all kept"
        );
      }
    })
  ));

test("a drained activation's fence is forgotten with its claims: the table keeps no entry per closed activation", () =>
  withClaims((claims) =>
    Effect.gen(function* forgotten() {
      const epoch = activation(`epoch-gone-${(unique += 1)}`);

      yield* claims.fence(epoch);
      assert.equal(yield* claims.isFenced(epoch), true);
      yield* claims.releaseAll(epoch);
      assert.equal(yield* claims.isFenced(epoch), false);
    })
  ));

test("spike 6: two independently loaded copies of the module share one table, exclude each other, and hand a claim over", async () => {
  const a = await loadCopy("a");
  const b = await loadCopy("b");

  assert.notEqual(
    a.WriterClaims,
    b.WriterClaims,
    "two evaluations of the module"
  );
  assert.notEqual(
    a.ClaimGranted,
    b.ClaimGranted,
    "each copy has its own classes"
  );

  const key = a.reviewClaim(freshSeal());

  const inA = await runPromise(
    Effect.service(a.WriterClaims).pipe(
      Effect.provide(a.WriterClaims.layer),
      Effect.map(authorityFixture)
    )
  );

  const inB = await runPromise(
    Effect.service(b.WriterClaims).pipe(
      Effect.provide(b.WriterClaims.layer),
      Effect.map(authorityFixture)
    )
  );

  // Copy A's holder steps down when asked: it finishes, then releases its own claim, with its own runtime.
  const asked = await runPromise(Ref.make(0));

  const stepDown = async () => {
    await Effect.runPromise(
      Ref.update(asked, (n) => n + 1).pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.andThen(inA.release(key, "a#1"))
      )
    );
  };

  assert.ok(
    a.ClaimResultSchema.guards.Granted(
      await runPromise(inA.claim(key, "a#1", activation("epoch-a"), stepDown))
    )
  );

  const held = await runPromise(
    inB.claim(key, "b#1", activation("epoch-b"), noYield)
  );

  assert.ok(b.ClaimResultSchema.guards.HeldBy(held), "B sees A's claim");
  assert.equal(held.holder, "a#1");

  // Two concurrent askers in B share one handover: A is asked once.
  await runPromise(
    Effect.all([inB.yield(key), inB.yield(key)], { concurrency: "unbounded" })
  );

  assert.equal(await runPromise(Ref.get(asked)), 1);
  assert.equal(await runPromise(inA.holderOf(key)), undefined);
  assert.ok(
    b.ClaimResultSchema.guards.Granted(
      await runPromise(inB.claim(key, "b#1", activation("epoch-b"), noYield))
    )
  );
  const handedOver = await runPromise(inA.holderOf(key));

  assert.equal(handedOver?.holder, "b#1");

  // Only the holder releases: a thunk that settles without releasing leaves the claim where it was.
  await runPromise(inA.yield(key));
  const kept = await runPromise(inB.holderOf(key));

  assert.equal(kept?.holder, "b#1");
  await runPromise(inB.release(key, "b#1"));
});

test("yield waits for the holder to finish, and a free key yields at once", () =>
  withClaims((claims) =>
    Effect.gen(function* waits() {
      const key = shipClaim(freshSession());
      const finish = yield* Deferred.make<true>();
      const context = yield* Effect.context<never>();

      yield* claims.yield(key);

      yield* claims.claim(key, "slow#1", activation("epoch-s"), () =>
        Effect.runPromiseWith(context)(
          Deferred.await(finish).pipe(
            Effect.andThen(claims.release(key, "slow#1")),
            Effect.asVoid
          )
        )
      );

      const yielding = yield* Effect.forkChild(claims.yield(key));
      yield* Effect.yieldNow;

      assert.ok(
        Option.isNone(
          yield* Fiber.await(yielding).pipe(Effect.timeoutOption("10 millis"))
        )
      );
      assert.equal((yield* claims.holderOf(key))?.holder, "slow#1");

      yield* Deferred.succeed(finish, true);
      assert.ok(Exit.isSuccess(yield* Fiber.await(yielding)));
      assert.equal(yield* claims.holderOf(key), undefined);
    })
  ));

test("an asker that stops waiting leaves the claim with its holder: the handover is the holder's, and the next asker joins it", () =>
  withClaims((claims) =>
    Effect.gen(function* interrupted() {
      const key = reviewClaim(freshSeal());
      const finish = yield* Deferred.make<true>();
      const context = yield* Effect.context<never>();
      const asked = yield* Ref.make(0);

      // The holder steps down only once its commit finishes, and releases its claim itself.
      yield* claims.claim(key, "holder#1", activation("epoch-h"), () =>
        Effect.runPromiseWith(context)(
          Ref.update(asked, (n) => n + 1).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.andThen(claims.release(key, "holder#1")),
            Effect.asVoid
          )
        )
      );

      const first = yield* Effect.forkChild(claims.yield(key));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(first);

      assert.equal(
        (yield* claims.holderOf(key))?.holder,
        "holder#1",
        "the holder keeps its claim until it has stepped down"
      );

      const second = yield* Effect.forkChild(claims.yield(key));
      yield* Effect.yieldNow;
      assert.equal((yield* claims.holderOf(key))?.holder, "holder#1");

      yield* Deferred.succeed(finish, true);
      yield* Fiber.join(second);

      assert.equal(yield* claims.holderOf(key), undefined);
      assert.equal(yield* Ref.get(asked), 1, "one handover, shared");
    })
  ));

test("a holder whose step-down fails keeps its claim: its writer may still commit", () =>
  withClaims((claims) =>
    Effect.gen(function* rejected() {
      const key = shipClaim(freshSession());

      yield* claims.claim(key, "broken#1", activation("epoch-r"), () =>
        Promise.reject(new Error("could not step down"))
      );
      yield* claims.yield(key);

      assert.equal((yield* claims.holderOf(key))?.holder, "broken#1");
      assert.ok(
        ClaimResultSchema.guards.HeldBy(
          yield* claims.claim(key, "asker#1", activation("epoch-q"), noYield)
        )
      );
      yield* claims.release(key, "broken#1");
    })
  ));

test("a handover that never settles is forgotten once its holder releases the claim: the key's next holder is asked through its own thunk", () =>
  withClaims((claims) =>
    Effect.gen(function* stale() {
      const key = reviewClaim(freshSeal());
      const context = yield* Effect.context<never>();

      // The first holder is asked to step down and never answers; its activation drains and releases the claim.
      yield* claims.claim(key, "stuck#1", activation("epoch-s"), () =>
        Effect.runPromiseWith(context)(Effect.never)
      );

      const stuck = yield* Effect.forkChild(claims.yield(key));
      yield* Effect.yieldNow;
      yield* claims.release(key, "stuck#1");
      yield* Fiber.interrupt(stuck);

      // A later holder steps down when asked.
      const asked = yield* Ref.make(0);

      yield* claims.claim(key, "next#1", activation("epoch-n"), () =>
        Effect.runPromiseWith(context)(
          Ref.update(asked, (n) => n + 1).pipe(
            Effect.andThen(claims.release(key, "next#1")),
            Effect.asVoid
          )
        )
      );

      const handedOver = yield* claims
        .yield(key)
        .pipe(Effect.timeoutOption("1 second"), Effect.map(Option.isSome));

      assert.equal(
        yield* Ref.get(asked),
        1,
        "the key's next holder was asked through its own thunk"
      );
      assert.ok(handedOver, "and its handover is the one waited for");
      assert.equal(yield* claims.holderOf(key), undefined);
    })
  ));

test("late settlement of a released writer's handover leaves its successor's native handover shared", () =>
  withClaims((claims) =>
    Effect.gen(function* lateHandover() {
      const key = reviewClaim(freshSeal());
      const old = Promise.withResolvers<true>();
      const next = Promise.withResolvers<true>();
      const started = yield* Deferred.make<true>();
      const context = yield* Effect.context<never>();
      let successorRequests = 0;

      yield* claims.claim(key, "old", activation("previous"), async () => {
        await old.promise;
      });

      const previous = yield* Effect.forkChild(claims.yield(key), {
        startImmediately: true,
      });

      assert.equal(yield* claims.release(key, "old"), true);

      yield* claims.claim(key, "next", activation("successor"), async () => {
        successorRequests += 1;
        Effect.runSyncWith(context)(Deferred.succeed(started, true));

        await next.promise;
      });
      const successor = yield* Effect.forkChild(claims.yield(key));
      yield* Deferred.await(started);
      yield* Effect.sync(() => old.resolve(true));
      yield* Fiber.join(previous);

      const joined = yield* Effect.forkChild(claims.yield(key), {
        startImmediately: true,
      });

      yield* Effect.sync(() => next.resolve(true));
      yield* Fiber.join(joined);
      yield* Fiber.join(successor);
      assert.equal(successorRequests, 1);
      assert.equal(yield* claims.release(key, "next"), true);
    })
  ));

test("the native authority slot distinguishes an empty holder token from absence and falls back for a missing epoch", () =>
  withClaims((claims) =>
    Effect.gen(function* missingEpoch() {
      const key = reviewClaim(freshSeal());
      const epoch = activation("fixture:ᚠ");
      yield* claims.claim(key, "", epoch, noYield);

      const slot: unknown = Object.getOwnPropertyDescriptor(
        globalThis,
        Symbol.for("@rc312/opencode-directorate/claims@1")
      )?.value;

      assert.ok(Predicate.hasProperty(slot, "epochs"));
      assert.ok(slot.epochs instanceof Map);
      assert.equal(slot.epochs.delete(key), true);

      const kept = yield* claims.holderOf(key);

      assert.deepEqual(
        [kept?.epoch, kept?.holder],
        ["", ""],
        "missing epoch falls back to the historical empty value"
      );

      const incumbent = yield* claims.claim(key, "next", epoch, noYield);
      assert.ok(ClaimResultSchema.guards.HeldBy(incumbent));
      assert.deepEqual([incumbent.holder, incumbent.epoch], ["", ""]);
      assert.deepEqual(yield* claims.releaseAll(activation("")), []);
      assert.equal(yield* claims.release(key, ""), true);
    })
  ));
