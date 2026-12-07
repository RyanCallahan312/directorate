// Scoped Effect-native synchronization primitives for deterministic concurrency tests:
// named checkpoints, scoped release/cancel gates, live-clock watchdogs with diagnostics,
// and virtual TestClock sleep-registration witnesses.
import {
  Clock,
  Data,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Queue,
  Scope,
} from "effect";
import type { Option } from "effect";
import { TestClock } from "effect/testing";

export type GateOutcome = "released" | "cancelled";

export type GateClosePolicy = "release" | "cancel";

export interface CheckpointSnapshot {
  readonly checkpointsSeen: readonly string[];
  readonly openGates: readonly string[];
}

export interface CheckpointDiagnostics {
  readonly snapshot: () => CheckpointSnapshot;
}

export interface WatchdogDetails {
  readonly checkpoints?: CheckpointDiagnostics | undefined;
  readonly label: string;
  readonly state?: string | undefined;
}

/** Failure raised by a bounded test watchdog or virtual-clock settle helper with live diagnostic context. */
export class HarnessWatchdogError extends Data.TaggedError(
  "HarnessWatchdogError"
)<{
  readonly checkpointsSeen: readonly string[];
  readonly label: string;
  readonly openGates: readonly string[];
  readonly state: string | undefined;
}> {
  override get message() {
    const seen =
      this.checkpointsSeen.length === 0
        ? "none"
        : this.checkpointsSeen.join(", ");

    const open =
      this.openGates.length === 0 ? "none" : this.openGates.join(", ");

    const detail = this.state ? `; state: ${this.state}` : "";

    return `Harness watchdog [${this.label}] timed out (checkpoints seen: ${seen}; open gates: ${open}${detail})`;
  }
}

export const harnessWatchdogError = ({
  checkpoints,
  label,
  state,
}: WatchdogDetails) => {
  const snapshot = checkpoints?.snapshot() ?? {
    checkpointsSeen: [],
    openGates: [],
  };

  return new HarnessWatchdogError({
    checkpointsSeen: snapshot.checkpointsSeen,
    label,
    openGates: snapshot.openGates,
    state,
  });
};

const liveSleep = (duration: Duration.Input) =>
  Effect.sleep(duration).pipe(
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue())
  );

export interface GateOptions {
  readonly onClose?: GateClosePolicy;
}

export interface WatchdogOptions {
  readonly duration?: Duration.Input;
  readonly state?: () => string;
}

/**
 * Tracks named checkpoints and scoped gates for one test, formatting seen checkpoints and still-open gates whenever a
 * bounded watchdog fails.
 */
export const checkpoints = Effect.sync(() => {
  const seen: string[] = [];
  const openGates = new Set<string>();

  const record = (name: string) => {
    seen.push(name);
  };

  const snapshot = (): CheckpointSnapshot => ({
    checkpointsSeen: [...seen],
    openGates: [...openGates],
  });

  const diagnostics: CheckpointDiagnostics = { snapshot };

  const watchdog = <A, E, R>(
    label: string,
    effect: Effect.Effect<A, E, R>,
    options: WatchdogOptions = {}
  ): Effect.Effect<A, E | HarnessWatchdogError, R> =>
    Effect.raceFirst(
      effect,
      liveSleep(options.duration ?? "5 seconds").pipe(
        Effect.andThen(
          Effect.failSync(() =>
            harnessWatchdogError({
              checkpoints: diagnostics,
              label,
              state: options.state?.(),
            })
          )
        )
      )
    );

  const checkpoint = <A = true>(name: string) =>
    Effect.gen(function* createCheckpoint() {
      const reached = yield* Deferred.make<A>();
      let recorded = false;

      const reachUnsafe = (value: A) => {
        if (!recorded) {
          recorded = true;
          record(name);
        }

        return Deferred.doneUnsafe(reached, Exit.succeed(value));
      };

      const reach = (value: A) => Effect.sync(() => reachUnsafe(value));

      return {
        await: Deferred.await(reached),
        awaitBounded: (options?: WatchdogOptions) =>
          watchdog(`checkpoint:${name}`, Deferred.await(reached), options),
        isReached: Deferred.isDone(reached),
        isReachedUnsafe: () => Deferred.isDoneUnsafe(reached),
        name,
        reach,
        reachUnsafe,
      };
    });

  const gate = (name: string, options: GateOptions = {}) =>
    Effect.gen(function* createGate() {
      const onClose: GateOutcome =
        options.onClose === "cancel" ? "cancelled" : "released";

      const entered = yield* Deferred.make<true>();
      const decision = yield* Deferred.make<GateOutcome>();

      const settle = (outcome: GateOutcome) =>
        Effect.sync(() => {
          const settled = Deferred.doneUnsafe(decision, Exit.succeed(outcome));

          if (settled) {
            openGates.delete(name);
            record(`${name}:${outcome}`);
          }
        });

      yield* Effect.addFinalizer(() => settle(onClose));

      const enter: Effect.Effect<GateOutcome> = Effect.suspend(() => {
        openGates.add(name);
        record(`${name}:entered`);
        Deferred.doneUnsafe(entered, Exit.succeed(true));

        return Deferred.await(decision).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              openGates.delete(name);
            })
          )
        );
      });

      return {
        cancel: settle("cancelled"),
        enter,
        entered: Deferred.await(entered),
        isEntered: Deferred.isDone(entered),
        isEnteredUnsafe: () => Deferred.isDoneUnsafe(entered),
        isOpen: Effect.sync(() => openGates.has(name)),
        name,
        release: settle("released"),
      };
    });

  return {
    checkpoint,
    diagnostics,
    gate,
    record,
    snapshot,
    watchdog,
  };
});

export type Checkpoints = Effect.Success<typeof checkpoints>;

export interface ArmedSleep {
  readonly dueAt: Option.Option<DateTime.Utc>;
  readonly duration: Duration.Duration;
}

/**
 * Wraps the active `TestClock` so every `Clock.sleep` registers on `TestClock` first and then announces its duration
 * and due timestamp, letting a test prove a deadline is armed before advancing virtual time.
 */
export const sleepWitness = (diagnostics?: CheckpointDiagnostics) =>
  TestClock.testClockWith((clock) =>
    Effect.gen(function* witness() {
      const armed = yield* Queue.unbounded<ArmedSleep>();

      const watchedClock: Clock.Clock = {
        ...clock,
        sleep: (duration) =>
          Effect.gen(function* watchedSleep() {
            const dueAt = DateTime.make(
              clock.currentTimeMillisUnsafe() + Duration.toMillis(duration)
            );

            const sleeper = yield* Effect.forkChild(clock.sleep(duration), {
              startImmediately: true,
            });

            yield* Queue.offer(armed, { dueAt, duration });
            yield* Fiber.join(sleeper);
          }),
      };

      const takeArmed = (
        label: string,
        duration: Duration.Input = "5 seconds"
      ) =>
        Effect.raceFirst(
          Queue.take(armed),
          liveSleep(duration).pipe(
            Effect.andThen(
              Effect.failSync(() =>
                harnessWatchdogError({
                  checkpoints: diagnostics,
                  label,
                  state: `virtualNow=${clock.currentTimeMillisUnsafe()}`,
                })
              )
            )
          )
        );

      const awaitArmed = (
        expected: Duration.Input,
        timeout: Duration.Input = "5 seconds"
      ) => {
        const duration = Duration.fromInputUnsafe(expected);

        const waitForExpected: Effect.Effect<ArmedSleep, HarnessWatchdogError> =
          Effect.gen(function* next() {
            const sleep = yield* takeArmed(
              `sleep:${Duration.toMillis(duration)}ms`,
              timeout
            );

            return Duration.equals(sleep.duration, duration)
              ? sleep
              : yield* waitForExpected;
          });

        return waitForExpected;
      };

      return {
        awaitArmed,
        clear: Queue.clear(armed).pipe(Effect.asVoid),
        clock: watchedClock,
        nextArmed: (timeout?: Duration.Input) =>
          takeArmed("sleep:any", timeout),
        provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.provideService(Clock.Clock, watchedClock)),
      };
    })
  );

export const scopedGate = (
  scope: Scope.Scope,
  sync: Checkpoints,
  name: string,
  options?: GateOptions
) => sync.gate(name, options).pipe(Scope.provide(scope));
