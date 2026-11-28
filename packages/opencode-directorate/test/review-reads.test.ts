// Lockless reads (plan R6): a read serves the live actor's seal where this activation holds the review, and the stored
// seal elsewhere, claiming nothing: a read from another Location never takes the review over.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { Claims, reviewClaim } from "../src/platform/claims.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { harness, repo, sealOf } from "./harness.ts";
import { runPromise } from "./logs.ts";

const holderOf = (seal: string) =>
  runPromise(
    Effect.flatMap(Effect.service(Claims), (claims) =>
      claims.holderOf(reviewClaim(SealIdSchema.make(seal)))
    ).pipe(Effect.provide(Claims.layer))
  );

test("a read from another Location serves the stored seal and leaves the review with the activation that holds it", async () => {
  // One Liaison session, seen by two Locations (its review is the first one's).
  const here = await harness(repo(), "lockless");
  const there = await harness(repo(), "lockless");

  const sealed = await here.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  await here.call("directorate_diff", { seal });
  const holder = await holderOf(seal);
  assert.ok(holder, "the review's actor runs where it was sealed");

  const waited = await there.call("directorate_wait", { seal });

  assert.match(
    waited.content,
    /No Auditor, Seat, or Compliance runs are running/u
  );
  assert.deepEqual(await holderOf(seal), holder, "nothing changed hands");
});
