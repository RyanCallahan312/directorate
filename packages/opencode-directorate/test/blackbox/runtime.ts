import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { Plugin } from "@opencode/plugin/effect";
import {
  Clock,
  ConfigProvider,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Logger,
  Predicate,
  Random,
  Scheduler,
  Scope,
} from "effect";
import { WebCrypto } from "effect/crypto";
import { TestClock } from "effect/testing";

import { recordingFs, startTime } from "./files.ts";
import { processLayer } from "./process.ts";
import type { Recording, Roots } from "./recording.ts";

const slot = Symbol.for("@rc312/opencode-directorate/inspect@1");

interface Inspection {
  readonly deadLetters: number;
  readonly settled: ReadonlyMap<string, () => boolean>;
}

const inspect = (): Inspection | undefined => {
  const value: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    slot
  )?.value;

  if (value === undefined) {
    return undefined;
  }

  if (
    !Predicate.isObject(value) ||
    !("layout" in value) ||
    value.layout !== 1 ||
    !("settled" in value) ||
    !(value.settled instanceof Map) ||
    !("deadLetters" in value) ||
    !Predicate.isNumber(value.deadLetters)
  ) {
    throw new Error("Unexpected inspect@1 layout");
  }

  return { deadLetters: value.deadLetters, settled: value.settled };
};

export const deadLetters = () => inspect()?.deadLetters ?? 0;

export const checkpoint = async (
  live: boolean,
  signal: AbortSignal,
  pending?: () => boolean
) => {
  const quiet = () => {
    const probes = inspect()?.settled;

    return live
      ? !pending?.() &&
          probes !== undefined &&
          probes.size > 0 &&
          [...probes.values()].every((probe) => probe())
      : !probes?.size;
  };

  const sample = async (): Promise<void> => {
    const before = quiet();
    await nextTurn(undefined, { signal });

    if (!before || !quiet()) {
      return sample();
    }
  };

  await sample();
};

const seededCrypto = () => {
  let counter = 0;

  type WebCryptoService = Parameters<typeof WebCrypto.layer>[0];

  const getRandomValues = <A extends NodeJS.ArrayBufferView | null>(
    bytes: A
  ): A => {
    if (!bytes) {
      throw new Error("Expected a random byte buffer");
    }

    const output = new Uint8Array(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength
    );

    for (let at = 0; at < output.length; at += 32) {
      const digest = createHash("sha256")
        .update(`directorate-oracle:${(counter += 1)}`)
        .digest();

      output.set(digest.subarray(0, output.length - at), at);
    }

    return bytes;
  };

  return {
    getRandomValues,
    randomUUID: () => crypto.randomUUID(),
    subtle: crypto.subtle,
  } satisfies WebCryptoService;
};

export const loadPlugin = async (entry: URL): Promise<Plugin.Plugin> => {
  const imported = await import(entry.href);
  const plugin: Plugin.Plugin | undefined = imported.default;

  if (!Predicate.isFunction(plugin?.effect)) {
    throw new TypeError(`No Effect plugin at ${entry.href}`);
  }

  return plugin;
};

const nativeWork = () => {
  const active = new Set<Promise<null>>();

  const track = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const done = Promise.withResolvers<null>();
      active.add(done.promise);

      return effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            active.delete(done.promise);
            done.resolve(null);
          })
        )
      );
    });

  // Let runnable fibers and their native continuations finish at this clock
  // instant. Host holds and virtual sleeps are not native work.
  const scheduler = new Scheduler.MixedScheduler("async", (task) => {
    let cancelled = false;

    const drain = async (): Promise<void> => {
      await nextTurn();

      if (cancelled) {
        return;
      }

      if (active.size) {
        await Promise.all(active);

        return drain();
      }

      task();
    };

    void drain();

    return () => {
      cancelled = true;
    };
  });

  return { scheduler, track };
};

export const withRuntime = <A>(
  roots: Roots,
  env: Record<string, string>,
  trace: Recording,
  use: (context: Runtime) => Promise<A>
) =>
  Effect.runPromise(
    Effect.gen(function* runWorld() {
      yield* TestClock.setTime(startTime);
      const clock = yield* Clock.Clock;
      const delegate = yield* FileSystem.FileSystem;
      const context = yield* Effect.context<never>();
      const run = Effect.runPromiseWith(context);
      const runExit = Effect.runPromiseExitWith(context);
      const native = nativeWork();
      const fs = recordingFs(delegate, roots.world, trace, native.track);

      return yield* Effect.tryPromise(() =>
        use({
          activate: (plugin, host, scope, signal) =>
            run(
              plugin
                .effect(host)
                .pipe(
                  Effect.provideService(Scope.Scope, scope),
                  Effect.provideService(FileSystem.FileSystem, fs)
                ),
              { signal }
            ),
          adjust: (millis, signal) =>
            run(TestClock.adjust(millis), {
              scheduler: native.scheduler,
              signal,
            }),
          close: (scope, signal) =>
            run(Scope.close(scope, Exit.void), { signal }),
          now: () => clock.currentTimeMillisUnsafe(),
          remove: (file, signal) => run(fs.remove(file), { signal }),
          run,
          runExit,
        })
      );
    }).pipe(
      Random.withSeed("directorate-oracle"),
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)),
          NodeFileSystem.layer,
          processLayer(roots, trace),
          TestClock.layer().pipe(
            Layer.provide(
              Layer.succeed(
                Scheduler.Scheduler,
                new Scheduler.MixedScheduler("sync")
              )
            )
          ),
          Logger.layer([]),
          WebCrypto.layer(seededCrypto())
        )
      )
    )
  );

export interface Runtime {
  readonly activate: (
    plugin: Plugin.Plugin<Scope.Scope | FileSystem.FileSystem>,
    host: Plugin.Context,
    scope: Scope.Closeable,
    signal: AbortSignal
  ) => Promise<void>;
  readonly adjust: (millis: number, signal: AbortSignal) => Promise<void>;
  readonly close: (
    scope: Scope.Closeable,
    signal: AbortSignal
  ) => Promise<void>;
  readonly now: () => number;
  readonly remove: (file: string, signal: AbortSignal) => Promise<void>;
  readonly run: <A, E>(
    effect: Effect.Effect<A, E>,
    options?: Effect.RunOptions
  ) => Promise<A>;
  readonly runExit: <A, E>(
    effect: Effect.Effect<A, E>,
    options?: Effect.RunOptions
  ) => Promise<Exit.Exit<A, E>>;
}
