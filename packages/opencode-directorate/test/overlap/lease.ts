import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { setImmediate as turn } from "node:timers/promises";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem, Layer, Predicate } from "effect";

import { slotField } from "./slots.ts";

export const holdVacate = (root: string) => {
  const file = path.join(root, "server.lease");
  const entered = Promise.withResolvers<true>();
  const release = Promise.withResolvers<true>();
  let armed = false;

  const layer = Layer.effect(
    FileSystem.FileSystem,
    FileSystem.FileSystem.pipe(
      Effect.map((fs) => ({
        ...fs,
        rename: (from: string, to: string) =>
          armed && from === file
            ? Effect.promise(() => {
                entered.resolve(true);

                return release.promise;
              }).pipe(Effect.andThen(fs.rename(from, to)))
            : fs.rename(from, to),
      }))
    )
  ).pipe(Layer.provide(NodeFileSystem.layer));

  return {
    arm: () => {
      armed = true;
    },
    entered: entered.promise,
    file,
    layer,
    release: () => release.resolve(true),
  };
};

export const heldLease = (
  root: string,
  vacate: ReturnType<typeof holdVacate>
) => {
  const key = `${process.pid}:${path.resolve(root)}`;
  const holding = slotField("lease@1", key);
  assert.ok(Predicate.hasProperty(holding, "released"));
  assert.ok(Predicate.isFunction(holding.released));
  assert.ok(Predicate.hasProperty(holding, "retain"));
  assert.ok(Predicate.isFunction(holding.retain));
  const released: unknown = holding.released();
  assert.ok(released instanceof Promise, "released returns a native Promise");
  const { retain } = holding;
  const text = readFileSync(vacate.file, "utf-8");
  let finished = false;

  const finish = async () => {
    await released;
    finished = true;
  };

  const termination = finish();

  return {
    stillHeld: () => {
      assert.equal(
        existsSync(vacate.file),
        true,
        "lease survives the old close"
      );
      assert.equal(
        readFileSync(vacate.file, "utf-8"),
        text,
        "same lease token"
      );
      assert.equal(slotField("lease@1", key), holding, "same live holding");
      assert.equal(finished, false, "released stays pending with another user");
    },
    vacate: async (closing: Promise<void>) => {
      await Promise.race([vacate.entered, closing]);
      await turn();
      assert.equal(existsSync(vacate.file), true, "last removal is still held");
      assert.equal(retain(), false, "the releasing holding cannot be retained");
      assert.equal(finished, false, "released stays pending until vacate ends");
      vacate.release();
      await closing;
      await termination;
      assert.equal(
        existsSync(vacate.file),
        false,
        "last release vacates lease"
      );
    },
  };
};
