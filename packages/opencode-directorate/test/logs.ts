import { onTestFinished } from "bun:test";
// The checks after each test: a warning or error the test's effects logged (through the runners in `memory-log.ts`) fails
// the test, through `afterEach(verifyLogs)`, unless the test declared it with `expectWarnings`; so does a dead letter, or
// a live entry it left in the plugin's shared tables.
import assert from "node:assert/strict";

import { LogLevel } from "effect";

import { inspectionDeadLetters, runChecks, verifyGlobals } from "./globals.ts";
import { takeLogged } from "./memory-log.ts";

export { runPromise, runPromiseExit } from "./memory-log.ts";

/** Returns an AbortSignal aborted when the current Bun test finishes. */
export const testSignal = (): AbortSignal => {
  const controller = new AbortController();
  onTestFinished(() => {
    controller.abort();
  });

  return controller.signal;
};

let expected: RegExp[] = [];

/** The warnings this test causes on purpose: each pattern must match a logged warning or error. */
export const expectWarnings = (...patterns: RegExp[]) => {
  expected.push(...patterns);
};

/** The process's dead letters when the last test ended: each test's own are the ones it adds. */
let seen = inspectionDeadLetters();

/**
 * Every warning or error the test logged was expected, and every expected one was logged; no actor of any Mailroom
 * dropped an event, unless the test declared a dead letter on purpose; and the test left nothing in the plugin's
 * process-wide tables that the next test would see (`verifyGlobals`).
 */
const verifyRecordedLogs = async () => {
  const deadLetters = inspectionDeadLetters();
  const dropped = deadLetters - seen;
  seen = deadLetters;

  const warnings = takeLogged()
    .filter(({ level }) => LogLevel.isGreaterThanOrEqualTo(level, "Warn"))
    .map(({ text }) => text);

  const patterns = expected;

  expected = [];

  await runChecks(
    () => {
      assert.ok(
        dropped === 0 ||
          patterns.some((pattern) => pattern.source.includes("dead letter")),
        `the test's actors dropped ${dropped} events (dead letters)`
      );
    },
    () => {
      assert.deepEqual(
        {
          missing: patterns
            .filter((pattern) => !warnings.some((w) => pattern.test(w)))
            .map(String),
          unexpected: warnings.filter(
            (w) => !patterns.some((pattern) => pattern.test(w))
          ),
        },
        { missing: [], unexpected: [] },
        "the test logged a warning it did not expect, or not one it expected"
      );
    }
  );
};

export const verifyLogs = async () => {
  await runChecks(verifyRecordedLogs, verifyGlobals, verifyRecordedLogs);
};
