import { afterEach, test } from "bun:test";
// The Claims change bulletin: a key's holder announces each committed change, and an observer in any activation or
// module copy hears it without looking at the store on a timer.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { reviewClaim } from "../../src/platform/claims.ts";
import type * as BulletinCopy from "../../src/platform/claims/change-bulletin.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

type BulletinModule = typeof BulletinCopy;

const loadCopy = (copy: string): Promise<BulletinModule> =>
  import(`../../src/platform/claims/change-bulletin.ts?bulletin=${copy}`);

let unique = 0;

const freshSeal = () =>
  SealIdSchema.make(
    `directorate-20261128000000-${(unique += 1).toString(16).padStart(6, "0")}`
  );

const bulletinOf = (copy: BulletinModule) =>
  runPromise(
    Effect.service(copy.ChangeBulletin).pipe(
      Effect.provide(copy.ChangeBulletin.layer)
    )
  );

test("an announcement in one module copy wakes a subscriber in another, until it unsubscribes", async () => {
  const a = await loadCopy("a");
  const b = await loadCopy("b");
  const inA = await bulletinOf(a);
  const inB = await bulletinOf(b);
  const key = reviewClaim(freshSeal());
  const other = reviewClaim(freshSeal());
  let heard = 0;

  const unsubscribe = await runPromise(
    inB.subscribe(key, () => {
      heard += 1;
    })
  );

  await runPromise(inA.announce(key));
  assert.equal(heard, 1, "B hears A's announcement");

  await runPromise(inA.announce(other));
  assert.equal(heard, 1, "another key's announcement is not heard");

  unsubscribe();
  await runPromise(inA.announce(key));
  assert.equal(heard, 1, "an unsubscribed listener hears nothing more");
});

test("a listener that throws breaks neither the announcer nor the other listeners", async () => {
  const a = await loadCopy("c");
  const inA = await bulletinOf(a);
  const key = reviewClaim(freshSeal());
  let heard = 0;

  const failing = await runPromise(
    inA.subscribe(key, () => {
      throw new Error("a listener's own failure");
    })
  );

  const counting = await runPromise(
    inA.subscribe(key, () => {
      heard += 1;
    })
  );

  await runPromise(inA.announce(key));
  assert.equal(heard, 1);

  failing();
  counting();
});

test("repeated registration of one bulletin listener has independent unsubscribe identity", async () => {
  const bulletin = await bulletinOf(await loadCopy("identity"));
  const key = reviewClaim(freshSeal());
  let deliveries = 0;

  const listener = (...payload: readonly unknown[]) => {
    assert.deepEqual(
      payload,
      [],
      "a bulletin sends invalidation, not a payload"
    );
    deliveries += 1;
  };

  const first = await runPromise(bulletin.subscribe(key, listener));
  const second = await runPromise(bulletin.subscribe(key, listener));
  assert.notEqual(first, second);
  await runPromise(bulletin.announce(key));
  assert.equal(deliveries, 2, "each registration delivers");

  first();
  await runPromise(bulletin.announce(key));
  assert.equal(
    deliveries,
    3,
    "the second registration survives first unsubscribe"
  );

  second();
  const replacement = await runPromise(bulletin.subscribe(key, listener));

  first();
  await runPromise(bulletin.announce(key));
  assert.equal(
    deliveries,
    4,
    "a stale unsubscribe cannot delete a replacement bucket"
  );

  replacement();
  await runPromise(bulletin.announce(key));
  assert.equal(deliveries, 4);
});
