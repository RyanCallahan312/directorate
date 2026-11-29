import assert from "node:assert/strict";
import { fork } from "node:child_process";
import path from "node:path";
import { afterEach, beforeEach } from "node:test";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Cause, Console, Effect, Exit, FileSystem, Predicate } from "effect";

import {
  captureSatelliteOutput,
  cleanSatelliteTap,
  dispatchFile,
  dispatchPairArgument,
  dispatchTitle,
} from "./ci/dispatch.ts";
import { verifyLogs } from "./logs.ts";
import type { Check } from "./property.ts";

const markerArg = dispatchPairArgument;

assert.ok(markerArg, "dispatch pair requires the CI marker");

const satelliteIsolation = "--test-isolation=none";
const satellite = process.execArgv.includes(satelliteIsolation);

assert.equal(
  satellite,
  process.send !== undefined,
  "dispatch satellite isolation and IPC must agree"
);

let activeSignal: AbortSignal | undefined;

if (satellite) {
  process.once("disconnect", () => process.exit(1));
  const { channel, connected } = process;

  if (!connected || !channel) {
    process.exit(1);
  }

  channel.unref();
}

beforeEach(({ name, signal }) => {
  activeSignal = name === dispatchTitle ? signal : undefined;
});

afterEach(() => {
  activeSignal = undefined;
});

const startSatellite = (tmp: string, signal: AbortSignal) => {
  signal.throwIfAborted();

  const child = fork(dispatchFile, [], {
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      TEMP: tmp,
      TMP: tmp,
      TMPDIR: tmp,
    },
    execArgv: [
      markerArg,
      "--test",
      satelliteIsolation,
      "--test-timeout=60000",
      `--test-name-pattern=^${dispatchTitle}$`,
      "--test-reporter=tap",
    ],
    killSignal: "SIGKILL",
    signal,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });

  const { promise, resolve } = Promise.withResolvers<number | Error>();
  let discards: unknown;
  let reports = 0;
  const stdout = captureSatelliteOutput();
  const stderr = captureSatelliteOutput();
  let problem: Error | undefined;
  let closed = false;

  child.stdout?.on("data", stdout.append);
  child.stderr?.on("data", stderr.append);
  child.on("message", (report) => {
    reports += 1;
    discards = report;
  });
  child.once("error", (error) => {
    problem = error;

    if (child.pid === undefined) {
      resolve(error);
    }
  });
  child.once("close", (code, killedBy) => {
    closed = true;
    const out = stdout.read();
    const err = stderr.read();
    const overflow = out.overflow || err.overflow;

    resolve(
      code === 0 &&
        !problem &&
        !overflow &&
        !err.text &&
        cleanSatelliteTap(out.text) &&
        reports === 1 &&
        Predicate.isNumber(discards) &&
        Number.isSafeInteger(discards) &&
        discards >= 0
        ? discards
        : new Error(
            `Dispatch satellite (pid ${child.pid}, exit ${code ?? killedBy}, reports ${reports})${problem ? `: ${problem.message}` : ""}${overflow ? " (output exceeded 32 KiB per stream)" : ""}\n${out.text}${err.text}`
          )
    );
  });

  const wait = Effect.promise(() => promise).pipe(
    Effect.map((result) => {
      if (result instanceof Error) {
        throw result;
      }

      return result;
    })
  );

  return {
    close: (interrupted: boolean) =>
      Effect.suspend(() => {
        if (child.pid === undefined) {
          return Effect.void;
        }

        if (closed || child.exitCode !== null || child.signalCode !== null) {
          return interrupted ? Effect.asVoid(wait) : Effect.void;
        }

        child.kill("SIGKILL");

        return Effect.asVoid(Effect.promise(() => promise));
      }),
    wait,
  };
};

const oddCases = (signal: AbortSignal) =>
  Effect.gen(function* runSatellite() {
    const fs = yield* FileSystem.FileSystem;

    // CI owns the parent directory even if this test process cannot finalize.
    const tmp = yield* fs.makeTempDirectoryScoped({
      directory: path.dirname(markerArg.slice("--env-file=".length)),
      prefix: "directorate-dispatch-satellite-",
    });

    return yield* Effect.acquireUseRelease(
      Effect.sync(() => startSatellite(tmp, signal)),
      ({ wait }) => wait,
      ({ close }, exit) =>
        close(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
    );
  }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer));

const onAbort = (signal: AbortSignal) =>
  Effect.callback<never>((resume) => {
    const stop = () => resume(Effect.interrupt);

    if (signal.aborted) {
      stop();

      return;
    }

    signal.addEventListener("abort", stop, { once: true });

    return Effect.sync(() => signal.removeEventListener("abort", stop));
  });

// Shards only discover failures. The original full check finds and shrinks the first one.
const probe = (passed: boolean) => {
  assert.ok(passed, "dispatch property falsified a generated case");

  return passed;
};

export const pair =
  (sequential: Check): Check =>
  (arbitrary, property, options) =>
    Effect.suspend(() => {
      const original = sequential(arbitrary, property, options);
      const signal = activeSignal;
      activeSignal = undefined;

      if (!signal || options?.replay !== undefined) {
        return original;
      }

      signal.throwIfAborted();
      const runs = options?.runs;
      assert.ok(
        runs &&
          runs >= 2 &&
          options.seed !== undefined &&
          (options.concurrency ?? 1) === 1
      );

      let calls = 0;
      let executed = 0;
      const offset = Number(satellite);

      const shard = sequential(
        arbitrary,
        (input) => {
          const index = calls;
          calls += 1;

          if (index % 2 !== offset) {
            return true;
          }

          executed += 1;

          const result = property(input);

          return Predicate.isBoolean(result)
            ? probe(result)
            : result.pipe(Effect.orDie, Effect.map(probe));
        },
        options
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            assert.equal(calls, runs);
            assert.equal(executed, Math.ceil((runs - offset) / 2));
          })
        )
      );

      if (satellite) {
        const { send } = process;
        assert.ok(send);

        return shard.pipe(
          Effect.tap(({ discards }) =>
            Effect.callback((resume) => {
              const sent = (error: Error | null) =>
                resume(error === null ? Effect.void : Effect.die(error));

              send.call(process, discards, sent);
            })
          )
        );
      }

      return Effect.gen(function* checkPair() {
        const paired = yield* Effect.exit(
          Effect.all([oddCases(signal), shard], { concurrency: 2 })
        );

        if (Exit.isSuccess(paired)) {
          const [odd, even] = paired.value;

          if (odd === even.discards) {
            return even;
          }
        }

        const failures = [
          Exit.isFailure(paired)
            ? Cause.squash(paired.cause)
            : new Error("dispatch halves reported different discard counts"),
        ];

        // The generated traces leave process-wide hints and log history even after their scopes close.
        const logs = yield* Effect.exit(Effect.sync(verifyLogs));

        if (Exit.isFailure(logs)) {
          failures.push(Cause.squash(logs.cause));
        }

        const evidence = new AggregateError(failures, "Dispatch pair evidence");
        yield* Console.error(evidence);
        yield* original;

        return yield* Effect.die(
          new Error(
            "Dispatch pair failed; the original sequential check passed",
            { cause: evidence }
          )
        );
      }).pipe(Effect.raceFirst(onAbort(signal)));
    });
