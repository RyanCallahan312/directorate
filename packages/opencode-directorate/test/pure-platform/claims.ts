// The process-wide Claims table: exclusive claims, compare-and-release, fencing, the session hints, and (Phase 0 spike 6)
// two independently evaluated copies of the module sharing one table, handing a claim over from one copy to the other.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Predicate,
  Ref,
  Schema,
} from "effect";

import { ActivationIdSchema } from "../../src/platform/activation-id.ts";
import {
  bindingClaim,
  claimKey,
  ClaimKeySchema,
  ClaimResultSchema,
  familyOf,
  reviewClaim,
  shipClaim,
} from "../../src/platform/claims.ts";
import type * as ClaimsCopy from "../../src/platform/claims.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import {
  authorityFixture,
  useProcessClaims,
  writerCapabilities,
} from "../process-claims.ts";
import type { ProcessClaims } from "../process-claims.ts";

afterEach(verifyLogs);

type ClaimsModule = typeof ClaimsCopy;

/** A fresh evaluation of claims.ts, as a second module revision or a second plugin copy in the process loads it. */
const loadCopy = (copy: string): Promise<ClaimsModule> =>
  import(`../../src/platform/claims.ts?copy=${copy}`);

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

const descriptorOf = (suffix: string) =>
  Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for(`@rc312/opencode-directorate/${suffix}`)
  );

const nativeField = (suffix: string, field: string) => {
  const value: unknown = descriptorOf(suffix)?.value;
  assert.ok(Predicate.hasProperty(value, field), `${suffix}.${field}`);

  return value[field];
};

test("the writer layer installs v1 authority and carryover with native, independent fields", async () => {
  assert.equal(
    descriptorOf("claims@1"),
    undefined,
    "authority is not installed by import"
  );
  assert.equal(
    descriptorOf("owed@1"),
    undefined,
    "carryover is not installed by import"
  );

  await withClaims(
    ({
      claim,
      fence,
      holderOf,
      hintLaunch,
      isFenced,
      leave,
      oweReconcile,
      releaseAll,
      takeLaunchHint,
      takeLeft,
      takeReconcile,
    }) =>
      Effect.gen(function* nativeFields() {
        const seal = freshSeal();
        const key = reviewClaim(seal);
        const epoch = activation("epoch:日本語");
        const holder = "writer:⊙";
        const call = "historic-call";
        const payload = '{"step":0}';

        for (const slot of ["claims@1", "owed@1"]) {
          const descriptor = descriptorOf(slot);
          assert.ok(descriptor);
          assert.deepEqual(
            [
              descriptor.enumerable,
              descriptor.configurable,
              descriptor.writable,
            ],
            [false, false, false],
            `${slot} is fixed`
          );
          assert.equal(nativeField(slot, "layout"), 1, `${slot} layout`);
        }

        yield* claim(key, holder, epoch, noYield);
        yield* fence(epoch);

        const epochs = nativeField("claims@1", "epochs");
        const holders = nativeField("claims@1", "holders");
        const fenced = nativeField("claims@1", "fenced");

        assert.ok(
          epochs instanceof Map &&
            holders instanceof Map &&
            fenced instanceof Set
        );
        assert.equal(
          epochs.get(key),
          epoch,
          "epochs contains the native activation"
        );
        assert.equal(
          holders.get(key),
          holder,
          "holders contains the native writer token"
        );
        assert.equal(
          fenced.has(epoch),
          true,
          "fenced contains the native activation"
        );
        assert.equal(yield* isFenced(epoch), true);
        assert.equal(yield* isFenced(activation(holder)), false);
        assert.equal((yield* holderOf(key))?.holder, holder);

        yield* hintLaunch(call, seal);
        yield* leave(key, payload);
        yield* oweReconcile(key);

        const launches = nativeField("owed@1", "launches");
        const left = nativeField("owed@1", "left");
        const reconcile = nativeField("owed@1", "reconcile");

        assert.ok(
          launches instanceof Map &&
            left instanceof Map &&
            reconcile instanceof Set
        );
        assert.equal(
          launches.get(call),
          seal,
          "launches contains the native seal ID"
        );
        assert.equal(
          left.get(key),
          payload,
          "left contains the exact family payload"
        );
        assert.equal(
          reconcile.has(key),
          true,
          "reconcile contains the native claim key"
        );
        assert.equal(yield* takeReconcile(key), true);
        assert.equal(
          yield* takeReconcile(key),
          false,
          "taking reconciliation consumes it"
        );
        assert.equal(yield* takeLaunchHint(call), seal);
        assert.equal(
          yield* takeLaunchHint(call),
          undefined,
          "taking a launch consumes its hint"
        );
        assert.equal(yield* takeLeft(key), payload);
        assert.equal(
          yield* takeLeft(key),
          undefined,
          "taking a handover consumes its text"
        );

        yield* releaseAll(epoch);
        assert.equal(fenced.has(epoch), false);
        assert.equal(holders.has(key), false);
        assert.equal(epochs.has(key), false);
      })
  );

  const authority = descriptorOf("claims@1")?.value;
  const carryover = descriptorOf("owed@1")?.value;
  await withClaims(() => Effect.void);
  assert.equal(descriptorOf("claims@1")?.value, authority);
  assert.equal(descriptorOf("owed@1")?.value, carryover);
});

test("each hint map evicts its oldest entry at 4096 and updating an entry refreshes its position", () =>
  withClaims((hints) =>
    Effect.gen(function* hintBounds() {
      const refreshed = freshSession();
      const evicted = freshSession();
      const parent = freshSession();
      const replacement = freshSession();
      const seal = freshSeal();
      const nextSeal = freshSeal();

      for (const child of [
        refreshed,
        evicted,
        ...Array.from({ length: 4094 }, freshSession),
      ]) {
        yield* hints.hintParent(child, parent);
        yield* hints.hintSeal(child, seal);
      }

      assert.equal(yield* hints.parentHint(evicted), parent);
      assert.equal(yield* hints.sealHint(evicted), seal);
      yield* hints.hintParent(refreshed, replacement);
      yield* hints.hintSeal(refreshed, nextSeal);

      const overflow = freshSession();
      yield* hints.hintParent(overflow, parent);
      yield* hints.hintSeal(overflow, seal);
      assert.equal(
        yield* hints.parentHint(evicted),
        undefined,
        "parent hints evict the oldest"
      );
      assert.equal(
        yield* hints.sealHint(evicted),
        undefined,
        "seal hints evict the oldest"
      );
      assert.equal(
        yield* hints.parentHint(refreshed),
        replacement,
        "parent updates refresh recency"
      );
      assert.equal(
        yield* hints.sealHint(refreshed),
        nextSeal,
        "seal updates refresh recency"
      );
    })
  ));

test("writer handover text replaces its predecessor, refreshes its retention and is consumed by key", () =>
  withClaims((carryover) =>
    Effect.gen(function* carryoverBounds() {
      const refreshed = reviewClaim(freshSeal());
      const evicted = reviewClaim(freshSeal());

      const others = Array.from({ length: 4094 }, () =>
        reviewClaim(freshSeal())
      );

      for (const key of [refreshed, evicted, ...others]) {
        yield* carryover.leave(key, "old");
      }

      yield* carryover.leave(refreshed, "new opaque\ttext");
      yield* carryover.leave(reviewClaim(freshSeal()), "overflow");
      assert.equal(
        yield* carryover.takeLeft(evicted),
        undefined,
        "the 4097th row evicts the oldest"
      );
      assert.equal(yield* carryover.takeLeft(refreshed), "new opaque\ttext");
      assert.equal(
        yield* carryover.takeLeft(refreshed),
        undefined,
        "only the first take receives the body"
      );
    })
  ));

test("claim keys use the three exact family prefixes, while family parsing does not require a valid claim", async () => {
  const { ClaimFamilySchema } = await loadCopy("family-inventory");
  const seal = freshSeal();
  const session = freshSession();

  assert.deepEqual(ClaimFamilySchema.literals, ["review", "ship", "binding"]);
  assert.equal(reviewClaim(seal), `review:${seal}`);
  assert.equal(shipClaim(session), `ship:${session}`);
  assert.equal(bindingClaim(session), `binding:${session}`);
  assert.equal(claimKey("review", "raw:値"), "review:raw:値");
  assert.ok(Schema.is(ClaimKeySchema)("ship:raw:値"));
  assert.ok(!Schema.is(ClaimKeySchema)("review:"));
  assert.ok(!Schema.is(ClaimKeySchema)("other:some-id"));
  assert.equal(Option.getOrUndefined(familyOf("review:")), "review");
  assert.equal(Option.getOrUndefined(familyOf("ship:x:y")), "ship");
  assert.equal(Option.getOrUndefined(familyOf("binding:x")), "binding");
  assert.ok(Option.isNone(familyOf("review")));
  assert.ok(Option.isNone(familyOf("other:some-id")));
});

test("retention sees held Review seal IDs, not invalid IDs, session keys or a session hint", () =>
  withClaims((claims) =>
    Effect.gen(function* retainedOwners() {
      const live = freshSeal();
      const hintedOnly = freshSeal();
      const epoch = activation("retention-fixture");
      const session = freshSession();

      yield* claims.claim(reviewClaim(live), "retention", epoch, noYield);
      yield* claims.claim(
        claimKey("review", "not-a-seal"),
        "retention",
        epoch,
        noYield
      );
      yield* claims.claim(shipClaim(session), "retention", epoch, noYield);
      yield* claims.hintSeal(session, hintedOnly);

      const kept = yield* claims.claimedSeals;
      assert.ok(kept.has(live));
      assert.ok(!kept.has(hintedOnly));
      assert.deepEqual([...kept], [live]);
      yield* claims.releaseAll(epoch);
      yield* claims.dropSealHint(session, hintedOnly);
    })
  ));

test("parent and seal hints are repeatable reads; enumerating seals returns a snapshot rather than the native table", () =>
  withClaims((hints) =>
    Effect.gen(function* independentHints() {
      const session = freshSession();
      const parent = freshSession();
      const older = freshSeal();
      const newer = freshSeal();

      yield* hints.hintParent(session, parent);
      yield* hints.hintSeal(session, older);

      const snapshot = yield* hints.sealHints;
      yield* hints.hintSeal(session, newer);
      assert.equal(
        snapshot.get(session),
        older,
        "enumeration is an independent snapshot"
      );
      snapshot.delete(session);
      assert.equal(yield* hints.parentHint(session), parent);
      assert.equal(
        yield* hints.parentHint(session),
        parent,
        "a parent lookup is not destructive"
      );
      assert.equal(yield* hints.sealHint(session), newer);
      assert.equal(
        yield* hints.sealHint(session),
        newer,
        "a seal lookup is not destructive"
      );
      assert.equal(
        yield* hints.holderOf(reviewClaim(newer)),
        undefined,
        "the hint does not claim its review"
      );
      yield* hints.dropParentHint(session);
      yield* hints.dropSealHint(session, newer);
    })
  ));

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
      const asked = yield* Ref.make(0);
      const runtime = yield* Effect.context<never>();

      yield* claims.claim(key, "broken#1", activation("epoch-r"), () =>
        Effect.runPromiseWith(runtime)(
          Ref.update(asked, (n) => n + 1).pipe(
            Effect.andThen(Effect.fail("could not step down"))
          )
        )
      );
      yield* claims.yield(key);

      assert.equal((yield* claims.holderOf(key))?.holder, "broken#1");
      assert.ok(
        ClaimResultSchema.guards.HeldBy(
          yield* claims.claim(key, "asker#1", activation("epoch-q"), noYield)
        )
      );
      yield* claims.yield(key);
      assert.equal(
        yield* Ref.get(asked),
        2,
        "another request retries handover"
      );
      assert.equal((yield* claims.holderOf(key))?.holder, "broken#1");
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
