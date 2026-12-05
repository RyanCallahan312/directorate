import { afterEach, test } from "bun:test";
// The process-wide Claims table: exclusive claims, compare-and-release, fencing, session hints, and
// two independently evaluated copies of the module sharing one table.
import assert from "node:assert/strict";

import { Effect, Option, Schema } from "effect";

import { ActivationIdSchema } from "../../src/platform/activation-id.ts";
import {
  bindingClaim,
  claimKey,
  ClaimKeySchema,
  ClaimResultSchema,
  familyOf,
  reviewClaim,
  SessionHints,
  writerCapabilities,
  WriterClaims,
} from "../../src/platform/claims.ts";
import type * as ClaimsCopy from "../../src/platform/claims.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { runPromise, verifyLogs } from "../logs.ts";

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

const freshCall = () => CallIdSchema.make(`call-claims-${(unique += 1)}`);

const activation = ActivationIdSchema.make;

const claimPorts = Effect.gen(function* claimPorts() {
  return { ...(yield* WriterClaims), ...(yield* SessionHints) };
});

const withClaims = <A, E>(
  body: (ports: Effect.Success<typeof claimPorts>) => Effect.Effect<A, E>
) =>
  runPromise(
    claimPorts.pipe(Effect.flatMap(body), Effect.provide(writerCapabilities))
  );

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

test("claim keys use the two exact family prefixes, while family parsing does not require a valid claim", async () => {
  const { ClaimFamilySchema } = await loadCopy("family-inventory");
  const seal = freshSeal();
  const session = freshSession();

  assert.deepEqual(ClaimFamilySchema.literals, ["review", "binding"]);
  assert.equal(reviewClaim(seal), `review:${seal}`);
  assert.equal(bindingClaim(session), `binding:${session}`);
  assert.equal(claimKey("review", "raw:値"), "review:raw:値");
  assert.ok(!Schema.is(ClaimKeySchema)("ship:raw:値"));
  assert.ok(!Schema.is(ClaimKeySchema)("review:"));
  assert.ok(!Schema.is(ClaimKeySchema)("other:some-id"));
  assert.equal(Option.getOrUndefined(familyOf("review:")), "review");
  assert.ok(Option.isNone(familyOf("ship:x:y")));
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

      yield* claims.claim(reviewClaim(live), epoch);
      yield* claims.claim(claimKey("review", "not-a-seal"), epoch);
      yield* claims.claim(bindingClaim(session), epoch);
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

test("claims are exclusive and only their holder may release them", () =>
  withClaims((claims) =>
    Effect.gen(function* exclusive() {
      const key = reviewClaim(freshSeal());
      const first = activation("epoch-first");
      const second = activation("epoch-second");
      assert.ok(
        ClaimResultSchema.guards.Granted(yield* claims.claim(key, first))
      );
      const held = yield* claims.claim(key, second);
      assert.ok(ClaimResultSchema.guards.HeldBy(held));
      assert.equal(held.holder, first);
      assert.equal(held.epoch, first);
      assert.equal(yield* claims.release(key, second), false);
      assert.equal((yield* claims.holderOf(key))?.holder, first);
      assert.equal(yield* claims.release(key, first), true);
      assert.ok(
        ClaimResultSchema.guards.Granted(yield* claims.claim(key, second))
      );
      assert.equal(yield* claims.release(key, second), true);
    })
  ));

test("fencing refuses new claims and releasing the fence leaves the other epoch's claims alone", () =>
  withClaims((claims) =>
    Effect.gen(function* fenced() {
      const mine = reviewClaim(freshSeal());
      const theirs = reviewClaim(freshSeal());
      const old = activation("epoch-old");
      const next = activation("epoch-new");
      yield* claims.claim(mine, old);
      yield* claims.claim(theirs, next);
      yield* claims.fence(old);

      const refused = yield* claims.claim(reviewClaim(freshSeal()), old);
      assert.ok(ClaimResultSchema.guards.Fenced(refused));
      assert.equal((yield* claims.holderOf(mine))?.holder, old);
      assert.deepEqual(yield* claims.releaseAll(old), [mine]);
      assert.equal(yield* claims.holderOf(mine), undefined);
      assert.equal((yield* claims.holderOf(theirs))?.holder, next);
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

test("launch hints retain the session and seal, consume once, and evict the oldest past 4096", () =>
  withClaims((hints) =>
    Effect.gen(function* boundedLaunches() {
      const session = freshSession();
      const seal = freshSeal();
      const first = freshCall();
      yield* hints.hintLaunch(first, seal, session);
      const kept = Array.from({ length: 4096 }, freshCall);

      for (const id of kept) {
        yield* hints.hintLaunch(id, seal, session);
      }

      assert.ok(Option.isNone(yield* hints.takeLaunchHint(first)));

      for (const id of kept) {
        const hint = Option.getOrThrow(yield* hints.takeLaunchHint(id));
        assert.equal(hint.seal, seal);
        assert.equal(hint.session, session);
        assert.ok(Option.isNone(yield* hints.takeLaunchHint(id)));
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

test("independently evaluated copies share authority without disturbing the incumbent", async () => {
  const a = await loadCopy("a");
  const b = await loadCopy("b");
  assert.notEqual(a.WriterClaims, b.WriterClaims);
  const key = a.reviewClaim(freshSeal());
  const first = activation("copy-first");
  const second = activation("copy-second");

  await runPromise(
    Effect.gen(function* sharedAuthority() {
      const owner = yield* a.WriterClaims.pipe(
        Effect.provide(a.WriterClaims.layer)
      );

      const contender = yield* b.WriterClaims.pipe(
        Effect.provide(b.WriterClaims.layer)
      );

      assert.ok(
        a.ClaimResultSchema.guards.Granted(yield* owner.claim(key, first))
      );
      const held = yield* contender.claim(key, second);
      assert.ok(b.ClaimResultSchema.guards.HeldBy(held));
      assert.equal(held.holder, first);
      assert.equal(yield* owner.release(key, first), true);
      assert.ok(
        b.ClaimResultSchema.guards.Granted(yield* contender.claim(key, second))
      );
      assert.equal(yield* contender.release(key, second), true);
    })
  );
});
