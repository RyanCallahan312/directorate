import assert from "node:assert/strict";
import path from "node:path";

import {
  Data,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Result,
  Schema,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  LedgerJson,
  migrateSealText,
  platformLayer,
  SealJson,
  SettingsStore,
} from "./bindings.ts";
import { generated } from "./generated.ts";
import type { Request, WireCase, WireResult } from "./protocol.ts";

const notAGitRepoBytes = new TextEncoder().encode(
  "fatal: not a git repository (or any of the parent directories): .git\n"
);

const notAGitRepoLayer = Layer.succeed(
  ChildProcessSpawner.ChildProcessSpawner,
  ChildProcessSpawner.make((command) => {
    if (ChildProcess.isStandardCommand(command) && command.command === "git") {
      const stderr = Stream.make(notAGitRepoBytes);

      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          all: stderr,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
          exitStatus: Effect.succeed(
            Data.taggedEnum<ChildProcessSpawner.ExitStatus>().Exited({
              code: ChildProcessSpawner.ExitCode(128),
            })
          ),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          pid: ChildProcessSpawner.ProcessId(process.pid),
          stderr,
          stdin: Sink.drain,
          stdout: Stream.empty,
          unref: Effect.succeed(Effect.void),
        })
      );
    }

    return Effect.sync(() => {
      throw new Error(`unexpected command in wire codecs: ${command._tag}`);
    });
  })
);

const jsonCodecs = {
  ledger: LedgerJson,
  seal: SealJson,
};

const textCodec = <S extends Schema.Codec<unknown, string>>(
  schema: S,
  value: string
) => {
  const read = Schema.decodeResult(schema)(value);

  return Result.isFailure(read)
    ? undefined
    : Schema.encodeSync(schema)(read.success);
};

export const readWrite = async ({
  cases,
  directory,
  sample,
}: Extract<Request, { op: "wire" }>) => {
  const file = path.join(directory, "directorate.json");

  return await Effect.runPromise(
    Effect.gen(function* roundTrip() {
      const settings = yield* SettingsStore;
      const fs = yield* FileSystem.FileSystem;

      const one = Effect.fnUntraced(function* one({
        format,
        id,
        text,
      }: WireCase): Effect.fn.Return<
        WireResult,
        Error,
        Layer.Success<typeof platformLayer>
      > {
        const rejected = {
          id,
          rejected: true,
        } as const;

        if (format === "settings") {
          yield* fs.writeFileString(file, text);
          const read = yield* settings.load(directory).pipe(Effect.result);

          if (Result.isFailure(read)) {
            assert.match(
              read.failure.message,
              /not valid Directorate settings/u
            );

            return rejected;
          }

          const result = yield* settings.write(
            "global",
            directory,
            read.success.global
          );

          const observation = {
            id,
          };

          if (result.removed) {
            assert.equal(
              yield* fs.exists(file),
              false,
              "unset settings must remove the file"
            );

            return observation;
          }

          return { ...observation, text: yield* fs.readFileString(file) };
        }

        const stored =
          format === "seal"
            ? Option.getOrElse(migrateSealText(text), () => text)
            : text;

        const out = textCodec(jsonCodecs[format], stored);

        return out === undefined ? rejected : { id, text: out };
      });

      const sampled = sample ? yield* generated : [];

      const written = yield* Effect.forEach([...cases, ...sampled], one, {
        concurrency: 1,
      });

      return { sampled, written };
    }).pipe(
      Effect.provide(
        platformLayer.pipe(
          Layer.provide(
            Layer.merge(
              ConfigProvider.layer(
                ConfigProvider.fromEnvRecord({
                  DIRECTORATE_SETTINGS: file,
                  DIRECTORATE_STATE_DIR: path.join(directory, "state"),
                })
              ),
              notAGitRepoLayer
            )
          )
        )
      )
    )
  );
};
