import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, Fiber, FileSystem, Latch, Predicate } from "effect";

import { recordingFs, rootsOf } from "./files.ts";
import { runScript } from "./host.ts";
import { recording } from "./recording.ts";
import { field } from "./world.ts";

const capture = async (order: readonly [string, string]) => {
  const { state, world } = rootsOf();
  const trace = recording();
  const review = "directorate-20260101000000-abcdef";
  const otherReview = "directorate-20260101000000-012345";
  const snapshot = path.join(state, review, "snapshot");
  const other = path.join(state, otherReview, "snapshot", "b.ts");

  const files = order.map((name) => path.join(snapshot, name));

  try {
    await Effect.runPromise(
      Effect.gen(function* captureWrites() {
        const native = yield* FileSystem.FileSystem;
        const entered = Latch.makeUnsafe();
        const requested = Latch.makeUnsafe();
        const release = Latch.makeUnsafe();
        const started: string[] = [];

        const fs = recordingFs(
          {
            ...native,
            writeFile: (file, bytes, options) =>
              Effect.sync(() => {
                started.push(file);
              }).pipe(
                Effect.andThen(
                  file === files[0]
                    ? entered.open.pipe(Effect.andThen(release.await))
                    : Effect.void
                ),
                Effect.andThen(native.writeFile(file, bytes, options))
              ),
          },
          world,
          trace,
          (effect) => effect
        );

        yield* fs.makeDirectory(snapshot, { recursive: true });
        yield* fs.makeDirectory(path.dirname(other), { recursive: true });

        const writes = yield* Effect.forEach(
          order,
          (name, index) =>
            Effect.gen(function* writeSnapshot() {
              if (index === 1) {
                yield* entered.await;
                yield* requested.open;
              }

              yield* fs.writeFile(path.join(snapshot, name), Buffer.from(name));
            }),
          { concurrency: "unbounded", discard: true }
        ).pipe(Effect.forkChild);

        yield* requested.await;
        yield* Effect.yieldNow;
        assert.deepEqual(started, files.slice(0, 1));
        yield* fs
          .writeFile(other, Buffer.from("independent"))
          .pipe(Effect.timeout("2 seconds"));
        assert.equal(readFileSync(other, "utf-8"), "independent");
        assert.ok(files.every((file) => !existsSync(file)));
        yield* release.open;
        yield* Fiber.join(writes);

        for (const name of order) {
          assert.equal(readFileSync(path.join(snapshot, name), "utf-8"), name);
        }
      }).pipe(Effect.provide(NodeFileSystem.layer))
    );

    const [independent, ...ordered] = trace.events;
    assert.equal(independent?.subject, `review:${otherReview}`);

    return ordered.map(({ data, subject }) => {
      const file = field(data, "file");
      assert.ok(Predicate.isString(file));
      assert.equal(subject, `review:${review}`);

      return [path.basename(file), field(field(data, "value"), "text")];
    });
  } finally {
    rmSync(world, { force: true, recursive: true });
  }
};

test("snapshot order is preserved without holding up another review", async () => {
  const forward = await capture(["a.ts", "b.ts"]);

  assert.deepEqual(forward, [
    ["a.ts", "a.ts"],
    ["b.ts", "b.ts"],
  ]);
  assert.deepEqual(await capture(["a.ts", "b.ts"]), forward);
  assert.deepEqual(await capture(["b.ts", "a.ts"]), forward.toReversed());
});

test("settings RPC records stable staged bytes before publishing", async () => {
  const entry = new URL(import.meta.resolve("@rc312/opencode-directorate"));

  const trace = await runScript(entry, {
    steps: [
      { op: "activate" },
      { op: "barrier" },
      {
        input: { scope: "global", settings: { mode: "full" } },
        method: "write",
        op: "rpc",
      },
      { op: "barrier" },
      { op: "close" },
      { op: "barrier" },
    ],
  });

  const home = trace.roots.HOME;
  assert.ok(home);

  const actions = trace.events.flatMap(({ data, kind }) => {
    const file = field(data, "file");

    return kind === "fs.write" &&
      Predicate.isString(file) &&
      (path.basename(file) === "settings.json" ||
        path.basename(file) === "payload") &&
      file.startsWith(`${home}${path.sep}`)
      ? [
          {
            action: field(data, "action"),
            file: path.relative(home, file),
            text: field(field(data, "value"), "text"),
          },
        ]
      : [];
  });

  assert.deepEqual(actions, [
    {
      action: "write",
      file: path.join(".directorate-settings-000001", "payload"),
      text: '{\n  "mode": "full"\n}\n',
    },
    {
      action: "rename",
      file: "settings.json",
      text: '{\n  "mode": "full"\n}\n',
    },
  ]);
});
