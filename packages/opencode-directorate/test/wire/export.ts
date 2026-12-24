import assert from "node:assert/strict";

import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
  Sink,
  Stream,
} from "effect";
import { badArgument } from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import {
  ActiveSeal,
  exportReview,
  Host,
  migrateRecords,
  migrateSealText,
  RecordSettlement,
  SealJson,
} from "./bindings.ts";
import { atState } from "./pair.ts";
import type { Request } from "./protocol.ts";

const encoder = new TextEncoder();

const fakeOpencodeHandle = (args: readonly string[]) => {
  const [command, action, value] = args;
  let stdout: Uint8Array = new Uint8Array(0);
  let code = 1;

  if (
    command === "session" &&
    action === "export" &&
    value === "ses_liaison2"
  ) {
    stdout = encoder.encode(
      `${JSON.stringify({ info: { id: value }, messages: [] })}\n`
    );
    code = 0;
  } else if (
    command === "api" &&
    action === "get" &&
    value !== undefined &&
    value.includes("/ses_liaison2/")
  ) {
    stdout = new Uint8Array([0xff, 0x00]);
    code = 0;
  }

  const stream = stdout.byteLength === 0 ? Stream.empty : Stream.make(stdout);

  return ChildProcessSpawner.makeHandle({
    all: stream,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.succeed(
      Data.taggedEnum<ChildProcessSpawner.ExitStatus>().Exited({
        code: ChildProcessSpawner.ExitCode(code),
      })
    ),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    pid: ChildProcessSpawner.ProcessId(process.pid),
    stderr: Stream.empty,
    stdin: Sink.drain,
    stdout: stream,
    unref: Effect.succeed(Effect.void),
  });
};

const cli = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.map((native) =>
      ChildProcessSpawner.make((request) =>
        ChildProcess.isStandardCommand(request) &&
        request.command === "opencode"
          ? Effect.succeed(
              fakeOpencodeHandle(request.args.filter(Predicate.isString))
            )
          : native.spawn(request)
      )
    )
  )
).pipe(
  Layer.provide(
    NodeChildProcessSpawner.layer.pipe(
      Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
    )
  )
);

export const exportArchive = async (
  request: Extract<Request, { op: "archive" | "archive-existing" }>
) => {
  const { root, seal: text } = request;

  return await Effect.runPromise(
    Effect.gen(function* exporting() {
      const { join } = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      yield* TestClock.setTime(Date.parse("2026-03-04T12:30:00Z"));

      const { id } = yield* Schema.decodeEffect(SealJson)(
        Option.getOrElse(migrateSealText(text), () => text)
      );

      const output = join(root, "exports");

      if (request.op === "archive") {
        const review = join(root, id);
        yield* fs.makeDirectory(join(review, "snapshot.g2", "empty"), {
          recursive: true,
        });
        yield* fs.writeFile(
          join(review, "snapshot.g2", "raw.bin"),
          Buffer.from([0xff, 0, 0xfe])
        );
        yield* fs.writeFileString(join(review, "seal.json"), text);
        yield* fs.writeFileString(join(review, "ledger.json"), request.ledger);
        yield* fs.writeFileString(
          join(review, "report.md"),
          "# Frozen directive\n"
        );
        yield* fs.writeFileString(
          join(review, "diff.patch"),
          "generation zero\n"
        );
        yield* fs.writeFileString(
          join(review, "diff.g2.patch"),
          "generation two\n"
        );
        yield* fs.writeFileString(
          join(review, "diff.g3.patch"),
          "uncommitted\n"
        );
      }

      // Invariant: an export follows the boot migration, as the Station runs it before tools.
      yield* migrateRecords();
      const { settle } = yield* RecordSettlement;

      // SAFETY: exportReview only reads app.version on the Host port.
      const host = fromPartial<Plugin.Context>({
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
              settle(seal).pipe(Effect.orDie, Effect.andThen(copy)),
          })
        ),
        Effect.provide(cli)
      );

      if (request.op === "archive") {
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
          yield* fs.readDirectory(output),
          [],
          "failed archive must not publish a final ZIP"
        );
      }

      const message = yield* publish;
      const files = yield* fs.readDirectory(output);
      assert.equal(files.length, 1, "only the completed ZIP is published");
      const [file] = files;
      assert.ok(file !== undefined && file !== "" && file.endsWith(".zip"));

      return { file: join(output, file), message };
    }).pipe(Effect.provide(Layer.merge(atState(root), TestClock.layer())))
  );
};
