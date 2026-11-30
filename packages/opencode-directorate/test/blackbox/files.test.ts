import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem, Predicate } from "effect";

import { recordingFs, rootsOf } from "./files.ts";
import { recording } from "./recording.ts";

const publishIntent = async (
  prefix = ".intent-",
  text = '{"kind":"takeover"}',
  destination = "ses_successor"
) => {
  const { world } = rootsOf();
  const parent = path.join(world, ".bindings");
  const occupied = path.join(parent, `${prefix}000001`);
  const final = path.join(parent, destination);
  const trace = recording();

  try {
    mkdirSync(occupied, { recursive: true });

    await Effect.runPromise(
      Effect.gen(function* publish() {
        const native = yield* FileSystem.FileSystem;
        const fs = recordingFs(native, world, trace, (effect) => effect);
        const options = { directory: parent, prefix, suffix: ".json" };

        const [first, second] = yield* Effect.gen(function* stage() {
          const source = yield* fs.makeTempFileScoped(options);
          const spare = yield* fs.makeTempFileScoped(options);

          assert.notEqual(path.dirname(source), path.dirname(spare));

          for (const file of [source, spare]) {
            assert.equal(path.dirname(path.dirname(file)), parent);
            assert.ok(path.basename(path.dirname(file)).startsWith(prefix));
            assert.equal(path.extname(file), ".json");
            assert.equal(readFileSync(file, "utf-8"), "");
          }

          yield* fs.writeFileString(source, text, { mode: 0o600 });
          yield* fs.rename(source, final);

          return [source, spare] as const;
        }).pipe(Effect.scoped);

        assert.ok(!existsSync(path.dirname(first)));
        assert.ok(!existsSync(path.dirname(second)));
        assert.ok(existsSync(occupied), "do not delete a collided directory");
        assert.equal(readFileSync(final, "utf-8"), text);
      }).pipe(Effect.provide(NodeFileSystem.layer))
    );

    return trace.events.map(({ data, kind }) => {
      assert.ok(Predicate.isObject(data) && Predicate.isString(data.file));

      return { ...data, file: path.relative(world, data.file), kind };
    });
  } finally {
    rmSync(world, { force: true, recursive: true });
  }
};

test("scoped staging paths replay across worlds without masking writes", async () => {
  const base = await publishIntent();

  assert.deepEqual(base, await publishIntent());
  assert.deepEqual(base, [
    {
      action: "write",
      file: path.join(".bindings", ".intent-000002", "000000000000.json"),
      kind: "fs.write",
      value: { text: '{"kind":"takeover"}' },
    },
    {
      action: "rename",
      file: path.join(".bindings", "ses_successor"),
      kind: "fs.write",
      value: { text: '{"kind":"takeover"}' },
    },
  ]);
  assert.notDeepEqual(base, await publishIntent(".changed-"));
  assert.notDeepEqual(
    base,
    await publishIntent(undefined, '{"kind":"takeover"} ')
  );
  assert.notDeepEqual(
    base,
    await publishIntent(undefined, undefined, "changed_destination")
  );
});
