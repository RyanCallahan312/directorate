// Closing an activation in the middle of a pair commit (seal.json and ledger.json through commit.json): the close waits
// for the commit, which is never torn; what was committed is on disk for the next activation, settled.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Schema,
  Scope,
} from "effect";

import { harness, reload, repo, sealOf, state } from "./harness.ts";
import { runPromise } from "./logs.ts";

/** A filesystem that, once armed, holds the next rename onto a commit.json until released. */
const holdingCommits = () => {
  let armed = false;
  const entered = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();

  const layer = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(Effect.service(FileSystem.FileSystem), (fs) => ({
      ...fs,
      rename: (from: string, to: string) =>
        armed && path.basename(to) === "commit.json"
          ? Effect.sync(() => {
              armed = false;
            }).pipe(
              Effect.andThen(Deferred.succeed(entered, true)),
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(fs.rename(from, to))
            )
          : fs.rename(from, to),
    }))
  ).pipe(Layer.provide(NodeFileSystem.layer));

  return {
    arm: () => {
      armed = true;
    },
    entered: () => runPromise(Deferred.await(entered)),
    layer,
    release: () => runPromise(Deferred.succeed(release, true)),
  };
};

const RefreshesSchema = Schema.fromJsonString(
  Schema.Struct({ refreshes: Schema.optional(Schema.Finite) })
);

test("closing an activation mid pair commit waits for it: the commit lands whole, and the next activation reads it settled", async () => {
  const fs = holdingCommits();
  const dir = repo();

  const h = await harness(
    dir,
    "pair-close",
    runPromise,
    undefined,
    undefined,
    fs.layer
  );

  const sealed = await h.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  // The code moved: re-containing it writes the seal and the ledger together.
  writeFileSync(path.join(dir, "src/b.ts"), "export const b = 3\n");

  fs.arm();
  const refreshing = h.call("directorate_refresh", { seal });
  await fs.entered();

  const closing = runPromise(Scope.close(h.scope, Exit.void));

  assert.equal(
    await Promise.race([closing.then(() => "closed"), delay(50, "waiting")]),
    "waiting",
    "the close waits for the commit in flight"
  );

  await fs.release();
  await closing;
  const refreshed = await refreshing;
  assert.match(refreshed.content, /Re-contained/u);

  const stored = Schema.decodeSync(RefreshesSchema)(
    readFileSync(path.join(state, seal, "seal.json"), "utf-8")
  );

  assert.equal(stored.refreshes, 1, "the committed seal is on disk");
  assert.equal(
    existsSync(path.join(state, seal, "commit.json")),
    false,
    "the pair is settled"
  );

  // The next activation reads the committed review: a second re-containment is refused.
  const reloaded = await reload(h);
  await assert.rejects(
    reloaded.call("directorate_refresh", { seal }),
    /already re-contained once/u
  );
});
