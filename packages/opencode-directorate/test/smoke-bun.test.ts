import { test } from "bun:test";
// The Bun smoke: one real activation over the fake host, run by Bun as OpenCode runs the plugin. The Station takes the
// lease in a temporary state root and boots; a tool call reaches the Review actor (seal a tiny repository and read it
// back), and closing the activation gives the lease up.
import assert from "node:assert/strict";
import path from "node:path";

import { Effect, Exit, Path, Scope } from "effect";

import { ProcessIdentity } from "../src/platform/process-identity.ts";
import { stationRoot } from "../src/records/lease.ts";
import { LEASE_FILE } from "../src/records/lease/file.ts";
import { runScoped } from "./effect-test.ts";
import { harness, repo, sealOf, settled, state } from "./harness.ts";
import { runPromise } from "./logs.ts";

const heartbeat = await runScoped(
  Effect.gen(function* heartbeat() {
    const paths = yield* Path.Path;

    return paths.join(
      stationRoot(paths, state, yield* ProcessIdentity),
      LEASE_FILE
    );
  })
);

test("the plugin's actors run under Bun: one activation leases, serves a review, and gives the lease up", async () => {
  const h = await harness(
    repo(),
    "bun-smoke",
    undefined,
    undefined,
    undefined,
    "native"
  );

  await settled();

  assert.ok(
    await Bun.file(heartbeat).exists(),
    "the Station started its heartbeat"
  );
  assert.equal(await Bun.file(path.join(state, LEASE_FILE)).exists(), false);

  const sealed = await h.call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);
  const read = await h.call("directorate_read", { path: "src/b.ts", seal });

  assert.match(read.content, /export const b = 2/u, "the review reads it back");

  await runPromise(Scope.close(h.scope, Exit.void));
  await settled();

  assert.equal(
    await Bun.file(heartbeat).exists(),
    false,
    "the last activation released its heartbeat"
  );
});
