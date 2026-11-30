import assert from "node:assert/strict";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Clock,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";

import { ProcessIdentity } from "../../src/platform/process-identity.ts";
import {
  Granted,
  HeldElsewhere,
  LEASE_FILE,
  ServerLease,
} from "../../src/records/lease.ts";
import { StateRoot } from "../../src/records/state-root.ts";

const { join } = nodePath;
const at = new Date("2026-01-01T00:00:00.000Z");

const withLease = <A, E>(
  root: string,
  pid: number,
  effect: Effect.Effect<A, E, ServerLease>
) => {
  mkdirSync(root, { recursive: true });

  return Effect.runPromise(
    Effect.gen(function* provideLease() {
      const fs = yield* FileSystem.FileSystem;

      return yield* effect.pipe(
        Effect.provide(ServerLease.layer),
        Effect.provideService(StateRoot, root),
        Effect.provideService(
          ProcessIdentity,
          ProcessIdentity.of({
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
};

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

export const writeLeases = (root: string, tokens: readonly string[]) =>
  withLease(
    root,
    4242,
    Effect.gen(function* writingLeases() {
      const lease = yield* ServerLease;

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

              return readFileSync(join(root, LEASE_FILE), "utf-8");
            }).pipe(Effect.scoped),
            Number(token)
          ),
        { concurrency: 1 }
      );
    })
  );

export const readLeases = (root: string, texts: readonly string[]) =>
  withLease(
    root,
    4243,
    Effect.gen(function* readingLeases() {
      const lease = yield* ServerLease;
      const file = join(root, LEASE_FILE);

      return yield* Effect.forEach(
        texts,
        (text) =>
          onClock(
            Effect.gen(function* inspectLease() {
              writeFileSync(file, text);
              utimesSync(file, at, at);

              if (Option.isNone(yield* lease.holder)) {
                return false;
              }

              const outcome = yield* lease.acquire.pipe(Effect.scoped);
              assert.ok(
                Schema.is(HeldElsewhere)(outcome),
                "fresh foreign lease must not be reclaimed"
              );
              assert.equal(
                readFileSync(file, "utf-8"),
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
