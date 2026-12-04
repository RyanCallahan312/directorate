import { test } from "bun:test";
// The Bun smoke: one real activation over the fake host, run by Bun as OpenCode runs the plugin. The Station takes the
// lease in a temporary state root and boots; a tool call reaches the Review actor (seal a tiny repository and read it
// back), a ship command reaches the Ship actor, and closing the activation gives the lease up.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";

import { Exit, Scope } from "effect";

import { LEASE_FILE } from "../src/records/lease/file.ts";
import { isolatedEnv } from "./env.ts";
import {
  globalSettings,
  harness,
  repo,
  sealOf,
  settled,
  state,
} from "./harness.ts";
import { runPromise } from "./logs.ts";

const leases = [
  path.join(
    isolatedEnv(state, globalSettings).XDG_STATE_HOME,
    "opencode-directorate",
    LEASE_FILE
  ),
  path.join(state, LEASE_FILE),
];

test("the plugin's actors run under Bun: one activation leases, serves a review and a ship, and gives the lease up", async () => {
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
    leases.every((lease) => existsSync(lease)),
    "the Station took the lease"
  );

  const sealed = await h.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);
  const read = await h.call("directorate_read", { path: "src/b.ts", seal });

  assert.match(read.content, /export const b = 2/u, "the review reads it back");

  // The Ship actor answers: this session has no ship.
  await assert.rejects(
    h.ship("status"),
    /No Directorate ship in this session/u
  );

  await runPromise(Scope.close(h.scope, Exit.void));
  await settled();

  assert.ok(
    leases.every((lease) => !existsSync(lease)),
    "closing the activation gave the lease up"
  );
});
