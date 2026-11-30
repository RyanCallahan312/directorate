import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

import type { Plugin } from "@opencode/plugin/effect";
import { Effect, FileSystem, Layer, Result, Schema, Sink } from "effect";
import { badArgument } from "effect/PlatformError";
import { TestClock } from "effect/testing";

import { Host } from "../../src/platform/platform.ts";
import { exportReview } from "../../src/records/export.ts";
import { ActiveSeal, Records } from "../../src/records/records.ts";
import { SealJson } from "../../src/seal/record.ts";
import { commandFixture } from "../fixtures.ts";
import { atState } from "./pair.ts";
import type { Request } from "./protocol.ts";

const { join } = nodePath;

const cli = commandFixture(
  "opencode",
  `
const [command, action, value] = process.argv.slice(1);
if (command === "session" && action === "export" && value === "ses_liaison2") {
  process.stdout.write(JSON.stringify({ info: { id: value }, messages: [] }) + "\\n");
} else if (command === "api" && action === "get" && value.includes("/ses_liaison2/")) {
  process.stdout.write(Buffer.from([0xff, 0x00]));
} else process.exit(1);
`
);

export const exportArchive = ({
  root,
  seal: text,
  ledger,
}: Extract<Request, { op: "archive" }>) =>
  Effect.runPromise(
    Effect.gen(function* exporting() {
      yield* TestClock.setTime(Date.parse("2026-03-04T12:30:00Z"));
      const { id } = yield* Schema.decodeEffect(SealJson)(text);
      const review = join(root, id);
      const output = join(root, "exports");
      mkdirSync(join(review, "snapshot.g2", "empty"), { recursive: true });
      writeFileSync(
        join(review, "snapshot.g2", "raw.bin"),
        Buffer.from([0xff, 0, 0xfe])
      );
      writeFileSync(join(review, "seal.json"), text);
      writeFileSync(join(review, "ledger.json"), ledger);
      writeFileSync(join(review, "report.md"), "# Frozen directive\n");
      writeFileSync(join(review, "diff.patch"), "generation zero\n");
      writeFileSync(join(review, "diff.g2.patch"), "generation two\n");
      writeFileSync(join(review, "diff.g3.patch"), "uncommitted\n");

      const records = yield* Records;
      const fs = yield* FileSystem.FileSystem;

      // SAFETY: exportReview only reads app.version on the Host port.
      const host = Object.assign(Object.create(null) as Plugin.Context, {
        app: { version: "wire-fixture" },
      });

      const publish = exportReview(id).pipe(
        Effect.provideService(Host, host),
        Effect.provideService(
          ActiveSeal,
          ActiveSeal.of({
            active: () => Effect.undefined,
            claimed: () => Effect.succeed(false),
            directory: () => Effect.undefined,
            quiesced: (seal, copy) =>
              records.settle(seal).pipe(Effect.orDie, Effect.andThen(copy)),
          })
        ),
        Effect.provide(cli)
      );

      let injected = false;

      const failed = yield* publish.pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            sink: (path, options) =>
              path.endsWith("/archive.zip")
                ? Sink.forEachArray((chunks: readonly Uint8Array[]) =>
                    Effect.sync(() => {
                      assert.ok(chunks.some((chunk) => chunk.length > 0));
                      injected = true;
                    }).pipe(
                      Effect.andThen(
                        Effect.fail(
                          badArgument({
                            description: "wire archive sink failure",
                            method: "sink",
                            module: "FileSystem",
                          })
                        )
                      )
                    )
                  )
                : fs.sink(path, options),
          })
        ),
        Effect.result
      );

      assert.ok(
        injected && Result.isFailure(failed),
        "archive must reach the failed sink"
      );
      assert.deepEqual(
        readdirSync(output),
        [],
        "failed archive must not publish a final ZIP"
      );

      const message = yield* publish;
      const files = readdirSync(output);
      assert.equal(files.length, 1, "only the completed ZIP is published");
      const [file] = files;
      assert.ok(file && file.endsWith(".zip"));

      return { file: join(output, file), message };
    }).pipe(Effect.provide(Layer.merge(atState(root), TestClock.layer())))
  );
