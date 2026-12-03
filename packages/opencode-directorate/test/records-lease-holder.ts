// A server process for records-lease.test.ts: takes the real server lease (DIRECTORATE_STATE_DIR and XDG_STATE_HOME come
// from its environment), prints "granted" or "held <pid>", and holds it until it is killed.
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

  process.stdout.write(
    `${LeaseOutcomeSchema.match(outcome, {
      Granted: () => "granted",
      HeldElsewhere: (held) => `held ${held.pid}`,
    })}\n`
  );

  return yield* Effect.never;
});

await Effect.runPromise(hold.pipe(Effect.scoped, Effect.provide(layer)));
