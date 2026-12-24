import { afterEach, test } from "bun:test";
// The Claims change bulletin: a key's holder announces each committed change, and an observer in any activation
// hears it without looking at the store on a timer.
import assert from "node:assert/strict";

import { Effect, Exit, Queue, Scope } from "effect";

import { reviewClaim } from "../../src/platform/claims.ts";
import { ChangeBulletin } from "../../src/platform/claims/change-bulletin.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

let unique = 0;

const freshSeal = () =>
  SealIdSchema.make(
    `directorate-20261128000000-${(unique += 1).toString(16).padStart(6, "0")}`
  );

const bulletinOf = async () =>
  await runPromise(
    Effect.service(ChangeBulletin).pipe(Effect.provide(ChangeBulletin.layer))
  );

test("an announcement in one activation wakes a subscriber in another, until its scope closes", async () => {
  const inA = await bulletinOf();
  const inB = await bulletinOf();
  const key = reviewClaim(freshSeal());
  const other = reviewClaim(freshSeal());

  await runPromise(
    Effect.gen(function* wakeup() {
      const scope = yield* Scope.make();
      const heard = yield* inB.subscribe(key).pipe(Scope.provide(scope));

      yield* inA.announce(key);
      assert.equal(yield* Queue.size(heard), 1, "B hears A's announcement");
      yield* Queue.take(heard);

      yield* inA.announce(other);
      assert.equal(
        yield* Queue.size(heard),
        0,
        "another key's announcement is not heard"
      );

      yield* Scope.close(scope, Exit.void);
      yield* inA.announce(key);
      assert.equal(
        yield* Queue.size(heard),
        0,
        "a closed subscription hears nothing more"
      );
    })
  );
});

test("burst announcements coalesce into one wakeup without blocking the announcer", async () => {
  const bulletin = await bulletinOf();
  const key = reviewClaim(freshSeal());

  await runPromise(
    Effect.gen(function* coalesce() {
      const heard = yield* bulletin.subscribe(key);

      yield* bulletin.announce(key);
      yield* bulletin.announce(key);
      yield* bulletin.announce(key);
      assert.equal(yield* Queue.size(heard), 1);
      yield* Queue.take(heard);
      assert.equal(yield* Queue.size(heard), 0);
    }).pipe(Effect.scoped)
  );
});

test("repeated subscriptions to one key have independent scope lifetimes", async () => {
  const bulletin = await bulletinOf();
  const key = reviewClaim(freshSeal());

  await runPromise(
    Effect.gen(function* independent() {
      const firstScope = yield* Scope.make();
      const secondScope = yield* Scope.make();

      const first = yield* bulletin
        .subscribe(key)
        .pipe(Scope.provide(firstScope));

      const second = yield* bulletin
        .subscribe(key)
        .pipe(Scope.provide(secondScope));

      yield* bulletin.announce(key);
      assert.equal(yield* Queue.size(first), 1, "first hears announcement");
      assert.equal(yield* Queue.size(second), 1, "second hears announcement");
      yield* Queue.take(first);
      yield* Queue.take(second);

      yield* Scope.close(firstScope, Exit.void);
      yield* bulletin.announce(key);
      assert.equal(yield* Queue.size(first), 0);
      assert.equal(
        yield* Queue.size(second),
        1,
        "the second subscription survives closing the first"
      );
      yield* Queue.take(second);

      yield* Scope.close(secondScope, Exit.void);
      const replacementScope = yield* Scope.make();

      const replacement = yield* bulletin
        .subscribe(key)
        .pipe(Scope.provide(replacementScope));

      yield* Scope.close(firstScope, Exit.void);
      yield* bulletin.announce(key);
      assert.equal(
        yield* Queue.size(replacement),
        1,
        "re-closing an earlier scope cannot delete a replacement bucket"
      );

      yield* Scope.close(replacementScope, Exit.void);
    })
  );
});
