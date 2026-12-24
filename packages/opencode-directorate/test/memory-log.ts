// Tests run their effects through these runners, which log into memory instead of the console. Nothing here reads or
// installs the plugin's process-wide tables: the checks after each test (`verifyLogs` in `logs.ts`) do that.
import { Cause, Effect, Logger, Predicate } from "effect";
import type { LogLevel } from "effect";

const logged: { level: LogLevel.LogLevel; text: string }[] = [];

const memory = Logger.make(({ cause, logLevel, message }) => {
  const parts: unknown[] = Array.isArray(message) ? message : [message];

  const causeItems = cause.reasons.length > 0 ? [Cause.pretty(cause)] : [];
  logged.push({
    level: logLevel,
    text: [
      ...parts.map((part) =>
        Predicate.isString(part) ? part : Bun.inspect(part, { depth: 8 })
      ),
      ...causeItems,
    ].join(" "),
  });
});

const quiet = Logger.layer([memory]);

/** `Effect.runPromise`, logging into memory. */
export const runPromise = async <A, E>(
  effect: Effect.Effect<A, E>,
  options?: Effect.RunOptions
) => await Effect.runPromise(effect.pipe(Effect.provide(quiet)), options);

/** `Effect.runPromiseExit`, logging into memory. */
export const runPromiseExit = async <A, E>(
  effect: Effect.Effect<A, E>,
  options?: Effect.RunOptions
) => await Effect.runPromiseExit(effect.pipe(Effect.provide(quiet)), options);

/** Everything logged since the last call, oldest first. */
export const takeLogged = () => logged.splice(0);
