// Tests run their effects through these runners, which log into memory instead of the console. Nothing here reads or
// installs the plugin's process-wide tables: the checks after each test (`verifyLogs` in `logs.ts`) do that.
import { inspect } from "node:util";

import { Cause, Effect, Logger, Predicate } from "effect";
import type { LogLevel } from "effect";

const logged: { level: LogLevel.LogLevel; text: string }[] = [];

const memory = Logger.make(({ cause, logLevel, message }) => {
  const parts: unknown[] = Array.isArray(message) ? message : [message];

  logged.push({
    level: logLevel,
    text: [
      ...parts.map((part) =>
        Predicate.isString(part) ? part : inspect(part, { depth: 8 })
      ),
      ...(cause.reasons.length > 0 ? [Cause.pretty(cause)] : []),
    ].join(" "),
  });
});

const quiet = Logger.layer([memory]);

/** `Effect.runPromise`, logging into memory. */
export const runPromise = <A, E>(
  effect: Effect.Effect<A, E>,
  options?: Effect.RunOptions
) => Effect.runPromise(effect.pipe(Effect.provide(quiet)), options);

/** `Effect.runPromiseExit`, logging into memory. */
export const runPromiseExit = <A, E>(
  effect: Effect.Effect<A, E>,
  options?: Effect.RunOptions
) => Effect.runPromiseExit(effect.pipe(Effect.provide(quiet)), options);

/** Everything logged since the last call, oldest first. */
export const takeLogged = () => logged.splice(0);
