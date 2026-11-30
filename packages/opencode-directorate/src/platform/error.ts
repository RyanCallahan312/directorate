import { Cause, Effect } from "effect";
import type { LogLevel } from "effect";

export const ignore = (message: string, log: LogLevel.Severity = "Debug") =>
  Effect.ignore({ log, message: `[directorate] ${message}` });

export const orWarn =
  <B = undefined>(message: string, fallback?: B) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(
      Effect.tapError((failure) =>
        Effect.logWarning(`[directorate] ${message}`, failure)
      ),
      Effect.orElseSucceed(() => fallback)
    );

export const warnUnlessInterrupted =
  (name: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(
              Cause.fromReasons<never>(
                cause.reasons.filter(Cause.isInterruptReason)
              )
            )
          : Effect.logWarning(`[directorate] ${name}: ${Cause.pretty(cause)}`)
      )
    );

export { warnUnlessInterrupted as recover };
