import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Plugin } from "@opencode/plugin/effect";
import {
  ConfigProvider,
  Effect,
  Layer,
  Option,
  Predicate,
  Result,
  Schema,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  BindingIntent,
  HandoverSchema,
  LedgerJson,
  platformLayer,
  SealJson,
  SessionIdSchema,
  SettingsStore,
  shipStorage,
} from "./bindings.ts";
import type { ShipState } from "./bindings.ts";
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

    return Effect.die(
      new Error(`unexpected command in wire codecs: ${command._tag}`)
    );
  })
);

const SESSION = SessionIdSchema.make("ses_wire");

const negativeZeros = <A>(value: A, keyPath = ""): string[] => {
  if (Object.is(value, -0)) {
    return [keyPath];
  }

  return Array.isArray(value) || Predicate.isObject(value)
    ? Object.entries(value).flatMap(([key, child]) =>
        negativeZeros(child, `${keyPath}/${key}`)
      )
    : [];
};

const jsonCodecs = {
  binding: Schema.fromJsonString(BindingIntent),
  ledger: LedgerJson,
  seal: SealJson,
};

const textCodec = <S extends Schema.Codec<unknown, string, never, never>>(
  schema: S,
  value: string
) => {
  const read = Schema.decodeResult(schema)(value);

  return Result.isFailure(read)
    ? undefined
    : Schema.encodeSync(schema)(read.success);
};

export const readWrite = ({
  cases,
  directory,
  sample,
}: Extract<Request, { op: "wire" }>) => {
  const file = path.join(directory, "directorate.json");

  return Effect.runPromise(
    Effect.gen(function* roundTrip() {
      const settings = yield* SettingsStore;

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
          decodedNegativeZeros: [],
          id,
          negativeZeros: [],
          rejected: true,
        } as const;

        if (format === "settings") {
          writeFileSync(file, text);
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
            decodedNegativeZeros: [],
            id,
            negativeZeros: [],
          };

          if (result.removed) {
            assert.equal(
              existsSync(file),
              false,
              "unset settings must remove the file"
            );

            return observation;
          }

          return { ...observation, text: readFileSync(file, "utf-8") };
        }

        if (format === "binding" || format === "ledger" || format === "seal") {
          const out = textCodec(jsonCodecs[format], text);

          if (out === undefined) {
            return rejected;
          }

          return {
            decodedNegativeZeros: [],
            id,
            negativeZeros: [],
            text: out,
          };
        }

        if (format === "handover") {
          const read = Schema.decodeUnknownResult(HandoverSchema)(
            JSON.parse(text)
          );

          if (Result.isFailure(read)) {
            return rejected;
          }

          const written = yield* Schema.encodeEffect(HandoverSchema)(
            read.success
          );

          return {
            decodedNegativeZeros: negativeZeros(read.success),
            id,
            negativeZeros: negativeZeros(written),
            text: JSON.stringify(written),
          };
        }

        let written: Schema.Json | undefined;
        const key = `${format === "ship" ? "ship" : "ship-attach"}:${SESSION}`;

        const storage = {
          get: (name: string) =>
            Effect.sync(() => {
              assert.equal(name, key);

              return JSON.parse(text);
            }),
          set: (name: string, value: Schema.Json) =>
            Effect.sync(() => {
              assert.equal(name, key);
              written = value;
            }),
        } satisfies Pick<Plugin.Context["storage"], "get" | "set">;

        // SAFETY: these storage operations use only get, set, and the location.
        const host = Object.assign(Object.create(null) as Plugin.Context, {
          location: { directory: "/wire" },
          storage,
        });

        const ship = shipStorage(host);
        let beforeWrite: ShipState | undefined;

        if (format === "ship") {
          const read = yield* ship.load(SESSION).pipe(Effect.result);

          if (Result.isFailure(read)) {
            return rejected;
          }

          assert.ok(read.success.ship, "present ship must decode to a ship");
          beforeWrite = read.success.ship;
          yield* ship.write(SESSION, read.success.ship);
        } else {
          const seal = Option.getOrUndefined(yield* ship.intent(SESSION));

          if (seal === undefined) {
            return rejected;
          }

          yield* ship.intend(SESSION, seal);
        }

        assert.notEqual(
          written,
          undefined,
          "wire adapter must call the actual host storage writer"
        );

        return {
          decodedNegativeZeros: negativeZeros(beforeWrite),
          id,
          negativeZeros: negativeZeros(written),
          text: JSON.stringify(written),
        };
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
