import assert from "node:assert/strict";

import { Effect, Layer, Result, Schema } from "effect";

import { bindingClaim, reviewClaim } from "../src/platform/claims.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { ClaimContested, nodeLayer } from "../src/platform/platform.ts";
import { LeaseGranted } from "../src/records/lease/protocol.ts";
import {
  recordClaims,
  ServerLease,
  StateRoot,
  writerPermit,
} from "../src/records/records.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";

const layer = ServerLease.station.pipe(
  Layer.provideMerge(StateRoot.layer),
  Layer.provideMerge(nodeLayer)
);

const probe = Effect.gen(function* probe() {
  const server = yield* ServerLease;
  assert.ok(Schema.is(LeaseGranted)(yield* server.acquire));
  const claims = yield* recordClaims;
  yield* claims.boot(Effect.void);
  const hold = yield* writerPermit;
  yield* hold(
    reviewClaim(SealIdSchema.make("directorate-20260101000000-123abc"))
  );
  yield* hold(bindingClaim(SessionIdSchema.make("ses_peer")));
  const seal = yield* Schema.decodeUnknownEffect(SealIdSchema)(process.argv[2]);

  const session = yield* Schema.decodeUnknownEffect(SessionIdSchema)(
    process.argv[3]
  );

  for (const key of [reviewClaim(seal), bindingClaim(session)]) {
    const attempt = yield* Effect.result(hold(key));

    if (Result.isFailure(attempt)) {
      assert.ok(Schema.is(ClaimContested)(attempt.failure));
      assert.equal(attempt.failure.detail, undefined);
    }

    console.log(Result.isSuccess(attempt) ? "granted" : "contested");
  }
});

await Effect.runPromise(probe.pipe(Effect.scoped, Effect.provide(layer)));
