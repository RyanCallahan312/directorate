import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, Layer } from "effect";

import { nodeProcessIdentity } from "../src/platform/process-identity.ts";
import { ServerLease } from "../src/records/lease.ts";
import { LeaseOutcomeSchema } from "../src/records/lease/protocol.ts";
import { StateRoot } from "../src/records/state-root.ts";

const layer = ServerLease.layer.pipe(
  Layer.provide(Layer.merge(StateRoot.layer, nodeProcessIdentity)),
  Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
);

const hold = Effect.gen(function* hold() {
  const lease = yield* ServerLease;
  const outcome = yield* lease.acquire;

  assert.ok(process.send !== undefined, "holder requires an IPC channel");
  process.send(
    LeaseOutcomeSchema.match(outcome, {
      Granted: () => "granted",
      HeldElsewhere: (held) => `held ${held.pid}`,
    })
  );

  return yield* Effect.never;
});

await Effect.runPromise(hold.pipe(Effect.scoped, Effect.provide(layer)));
