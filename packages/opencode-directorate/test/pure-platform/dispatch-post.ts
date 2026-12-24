import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";

import { tapWrite } from "../../src/dispatch/post.ts";
import { ActivationIdSchema } from "../../src/platform/activation-id.ts";
import { reviewClaim } from "../../src/platform/claims.ts";
import { ClaimContested } from "../../src/platform/mailroom.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { ReviewDoor } from "../../src/seal/seal.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const seal = SealIdSchema.make("directorate-20261128100000-d17abc");

test("a timed-out tap releases delivery, and the posted callback logs its later refusal once", async () => {
  expectWarnings(/probe:[\s\S]*ClaimContested/u);

  await runPromise(
    Effect.gen(function* postedRefusal() {
      const failure = new ClaimContested({
        holder: ActivationIdSchema.make("elsewhere"),
        key: reviewClaim(seal),
      });

      const release = yield* Deferred.make<true>();
      const heard = yield* Deferred.make<true>();
      const posted = yield* Deferred.make<true>();
      const scope = yield* Effect.scope;

      const ports = {
        post: (_seal, _writer, _transition, then) =>
          Effect.gen(function* acceptPost() {
            yield* Deferred.await(release).pipe(
              Effect.andThen(then(Exit.fail(failure))),
              Effect.andThen(Deferred.succeed(heard, true)),
              Effect.forkScoped,
              Scope.provide(scope)
            );
            yield* Deferred.succeed(posted, true);

            return {
              afterHandled: Deferred.await(heard).pipe(
                Effect.andThen(Effect.fail(failure))
              ),
            };
          }),
      } satisfies Pick<ReviewDoor["Service"], "post">;

      const tap = yield* tapWrite(ports, seal, "probe", () =>
        Effect.succeed({ out: undefined })
      ).pipe(Effect.forkChild);

      yield* Deferred.await(posted);
      yield* TestClock.adjust("9999 millis");
      assert.equal(tap.pollUnsafe(), undefined);
      yield* TestClock.adjust("1 millis");
      yield* Fiber.join(tap);
      assert.equal(yield* Deferred.isDone(heard), false);
      yield* Deferred.succeed(release, true);
      yield* Deferred.await(heard);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );
});
