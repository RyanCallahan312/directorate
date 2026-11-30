import assert from "node:assert/strict";
import { rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { Clock, Effect, FileSystem, Scope } from "effect";

import { rootsOf, startTime } from "./files.ts";
import { recording } from "./recording.ts";
import { withRuntime } from "./runtime.ts";
import { worldFor } from "./world.ts";

test("one clock advance drains every native lease read and timestamp write", async () => {
  const roots = rootsOf();
  const trace = recording();
  const lease = path.join(roots.world, "server.lease");
  const scope = Scope.makeUnsafe();
  const signal = AbortSignal.timeout(5000);
  const interval = 7000;
  const beats = [1, 2, 3, 4].map((tick) => startTime + tick * interval);

  try {
    writeFileSync(lease, "fixture lease");
    await withRuntime(roots, {}, trace, async (runtime) => {
      const world = worldFor(roots, trace, runtime.now);
      const { context } = await runtime.run(world.activate, { signal });

      try {
        await runtime.activate(
          {
            effect: () =>
              Effect.gen(function* beat() {
                const fs = yield* FileSystem.FileSystem;

                for (const _ of beats) {
                  yield* Effect.sleep(interval);
                  yield* fs.stat(lease);
                  yield* fs.readFileString(lease);
                  const now = new Date(yield* Clock.currentTimeMillis);
                  yield* fs.utimes(lease, now, now);
                }
              }).pipe(Effect.orDie, Effect.forkScoped, Effect.asVoid),
            id: "oracle-clock-test",
          },
          context,
          scope,
          signal
        );
        await runtime.adjust(30_000, signal);

        assert.equal(runtime.now(), startTime + 30_000);
        assert.equal(statSync(lease).mtimeMs, beats.at(-1));
        assert.deepEqual(
          trace.events.map(({ data, kind }) => ({ data, kind })),
          beats.flatMap((beat) => [
            { data: { file: lease, text: "fixture lease" }, kind: "fs.read" },
            {
              data: {
                action: "utimes",
                file: lease,
                value: { modified: new Date(beat).toISOString() },
              },
              kind: "fs.write",
            },
          ])
        );
      } finally {
        await runtime.close(scope, signal);
      }
    });
  } finally {
    rmSync(roots.world, { force: true, recursive: true });
  }
});
