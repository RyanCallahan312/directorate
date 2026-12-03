import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Execution } from "@opencode/schema/session-event";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import { tapWrite } from "../../src/feature/dispatch/post.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import {
  ClaimContested,
  reviewClaim,
  TappedAt,
  WriterCarryover,
} from "../../src/platform/platform.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { ReviewDoor, ReviewReconciliation } from "../../src/seal/seal.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const seal = SealIdSchema.make("directorate-20261128100000-d17abc");
const key = reviewClaim(seal);
const child = SessionIdSchema.make("ses_post-proof");

const event = Schema.decodeSync(Execution.Succeeded)({
  created: 0,
  data: { sessionID: child },
  durable: { aggregateID: child, seq: 1, version: 1 },
  id: "evt_post_proof",
  type: "session.execution.succeeded",
});

test("a tap deadline cannot take failure ownership back from the posted callback", () =>
  runPromise(
    Effect.gen(function* callbackWins() {
      const carryover = yield* WriterCarryover;
      const failure = new ClaimContested({ holder: "elsewhere", key });
      const callbackHeard = yield* Deferred.make<true>();
      const allowReceipt = yield* Deferred.make<true>();
      const receipt = yield* Deferred.make<never, ClaimContested>();

      yield* Effect.addFinalizer(() => carryover.takeReconcile(key));

      const ports = {
        post: (_seal, _writer, _transition, then) =>
          Effect.gen(function* posted() {
            yield* then(Exit.fail(failure)).pipe(
              Effect.andThen(Deferred.succeed(callbackHeard, true)),
              Effect.andThen(Deferred.await(allowReceipt)),
              Effect.andThen(Deferred.fail(receipt, failure)),
              Effect.forkChild
            );

            const afterHandled = Deferred.await(receipt);

            return { afterHandled };
          }),
        reconcile: () =>
          Effect.die("a late callback must not own this failure"),
      } satisfies Pick<ReviewDoor["Service"], "post"> &
        Pick<ReviewReconciliation["Service"], "reconcile">;

      const share = yield* tapWrite(ports, event, seal, "probe", () =>
        Effect.succeed({ out: undefined })
      ).pipe(Effect.exit, Effect.forkChild);

      yield* Deferred.await(callbackHeard);
      yield* TestClock.adjust("10 seconds");
      assert.equal(
        share.pollUnsafe(),
        undefined,
        "the callback won, so the tap is still waiting for its receipt"
      );

      yield* Deferred.succeed(allowReceipt, true);
      const out = yield* Fiber.join(share);

      assert.ok(Exit.isFailure(out));
      assert.match(
        String(out.cause),
        /TapWriteFailed: probe:.*ClaimContested/su
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(TappedAt, Option.none()),
      Effect.provide(Layer.merge(WriterCarryover.layer, TestClock.layer()))
    )
  ));
