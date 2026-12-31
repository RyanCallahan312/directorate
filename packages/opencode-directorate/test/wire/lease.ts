import assert from "node:assert/strict";
import { hostname } from "node:os";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Clock,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from "effect";

import {
  Granted,
  HeldElsewhere,
  LEASE_FILE,
  ProcessIdentity,
  ServerLease,
  StateRoot,
} from "./bindings.ts";

const at = new Date("2026-01-01T00:00:00.000Z");

const withLease = async <A, E>(
  root: string,
  pid: number,
  effect: Effect.Effect<A, E, ServerLease | FileSystem.FileSystem | Path.Path>
) =>
  await Effect.runPromise(
    Effect.gen(function* provideLease() {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(root, { recursive: true });

      return yield* effect.pipe(
        Effect.provide(ServerLease.layer),
        Effect.provideService(StateRoot, root),
        Effect.provideService(
          ProcessIdentity,
          ProcessIdentity.of({
            host: hostname(),
            startedAt: 1,
            isAlive: (other) => Effect.succeed(other === 4242),
            pid,
          })
        ),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            // Isolate the wire clock from the calendar range of the filesystem's mtime.
            utimes: (file) => fs.utimes(file, at, at),
          })
        )
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeFileSystem.layer,
          NodePath.layer,
          ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))
        )
      )
    )
  );

const onClock = <A, E, R>(effect: Effect.Effect<A, E, R>, time: number) =>
  Effect.clockWith((clock) =>
    Effect.provideService(effect, Clock.Clock, {
      currentTimeMillis: Effect.succeed(time),
      currentTimeMillisUnsafe: () => time,
      currentTimeNanos: clock.currentTimeNanos,
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      sleep: (duration) => clock.sleep(duration),
    })
  );

export const writeLeases = async (root: string, tokens: readonly string[]) =>
  await withLease(
    root,
    4242,
    Effect.gen(function* writingLeases() {
      const lease = yield* ServerLease;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(root, LEASE_FILE);

      return yield* Effect.forEach(
        tokens,
        (token) =>
          onClock(
            Effect.gen(function* acquireLease() {
              const outcome = yield* lease.acquire;
              assert.ok(
                Schema.is(Granted)(outcome),
                `lease writer must acquire at ${token}`
              );

              return yield* fs.readFileString(file);
            }).pipe(Effect.scoped),
            Number(token)
          ),
        { concurrency: 1 }
      );
    })
  );

export const readLeases = async (root: string, texts: readonly string[]) =>
  await withLease(
    root,
    4243,
    Effect.gen(function* readingLeases() {
      const lease = yield* ServerLease;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(root, LEASE_FILE);

      return yield* Effect.forEach(
        texts,
        (text) =>
          onClock(
            Effect.gen(function* inspectLease() {
              yield* fs.writeFileString(file, text);
              yield* fs.utimes(file, at, at);

              if (Option.isNone(yield* lease.holder)) {
                return false;
              }

              const outcome = yield* lease.acquire.pipe(Effect.scoped);
              assert.ok(
                Schema.is(HeldElsewhere)(outcome),
                "fresh foreign lease must not be reclaimed"
              );
              assert.equal(
                yield* fs.readFileString(file),
                text,
                "contender must not overwrite the lease"
              );

              return true;
            }),
            at.getTime()
          ),
        { concurrency: 1 }
      );
    })
  );
