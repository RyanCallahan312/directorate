import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";

import type { SessionEvent } from "../src/feature/dispatch/events.ts";
import { tapWrite } from "../src/feature/dispatch/post.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import {
  ClaimContested,
  Claims,
  WriterCarryover,
  reviewClaim,
  TappedAt,
} from "../src/platform/platform.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { Sessions } from "../src/seal/seal.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const seal = SealIdSchema.make("directorate-20261128100000-d17abc");
const key = reviewClaim(seal);
const child = SessionIdSchema.make("ses_post-proof");

// SAFETY: the tap reads only the supplied event fields and the failure shares no replay Location.
const event = Object.assign(Object.create(null) as SessionEvent, {
  created: 0,
  data: { sessionID: child },
  id: "evt-post-proof",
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

      const sessions = Sessions.of({
        // SAFETY: the direct tap write reaches only these two methods.
        ...(Object.create(null) as Sessions["Service"]),
        post: (_seal, _writer, _transition, then) =>
          Effect.gen(function* posted() {
            yield* then(Exit.fail(failure)).pipe(
              Effect.andThen(Deferred.succeed(callbackHeard, true)),
              Effect.andThen(Deferred.await(allowReceipt)),
              Effect.andThen(Deferred.fail(receipt, failure)),
              Effect.forkChild
            );

            const afterHandled = Deferred.await(receipt);

            return { afterHandled, settled: afterHandled };
          }),
        reconcile: () =>
          Effect.die("a late callback must not own this failure"),
      });

      const share = yield* tapWrite(sessions, event, seal, "probe", () =>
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
      Effect.provide(Layer.merge(Claims.layer, TestClock.layer()))
    )
  ));
