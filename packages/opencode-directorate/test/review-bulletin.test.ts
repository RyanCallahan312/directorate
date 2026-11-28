// The Claims change bulletin: a key's holder announces each committed change, and an observer in any activation or
// module copy hears it without looking at the store on a timer.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Effect } from "effect";

import type * as ClaimsCopy from "../src/platform/claims.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

type ClaimsModule = typeof ClaimsCopy;

/** A fresh evaluation of claims.ts, as a second module revision or a second plugin copy in the process loads it. */
const loadCopy = (copy: string): Promise<ClaimsModule> =>
  import(`../src/platform/claims.ts?bulletin=${copy}`);

let unique = 0;

const freshSeal = () =>
  SealIdSchema.make(
    `directorate-20261128000000-${(unique += 1).toString(16).padStart(6, "0")}`
  );

const claimsOf = (copy: ClaimsModule) =>
  runPromise(
    Effect.service(copy.Claims).pipe(Effect.provide(copy.Claims.layer))
  );

test("an announcement in one module copy wakes a subscriber in another, until it unsubscribes", async () => {
  const a = await loadCopy("a");
  const b = await loadCopy("b");
  const inA = await claimsOf(a);
  const inB = await claimsOf(b);
  const key = a.reviewClaim(freshSeal());
  const other = a.reviewClaim(freshSeal());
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
  const inA = await claimsOf(a);
  const key = a.reviewClaim(freshSeal());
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
