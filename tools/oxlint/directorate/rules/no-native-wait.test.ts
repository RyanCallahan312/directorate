import { RuleTester } from "oxlint/plugins-dev";

import { noNativeWaitRule } from "./no-native-wait.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const waitError = { messageId: "nativeWait" };
const promiseTimerError = { messageId: "promiseTimer" };
const importError = { messageId: "timerImport" };

tester.run("directorate/no-native-wait", noNativeWaitRule, {
  invalid: [
    {
      code: "setTimeout(() => {}, 10); setInterval(() => {}, 50);",
      errors: [waitError, waitError],
      name: "direct global timer calls",
    },
    {
      code: 'globalThis.setTimeout(() => {}, 10); window["setInterval"](() => {}, 20);',
      errors: [waitError, waitError],
      name: "timers accessed via global object",
    },
    {
      code: "const wait = setTimeout; wait(() => {}, 10);",
      errors: [waitError],
      name: "aliased global setTimeout call",
    },
    {
      code: "const g = globalThis; const { setInterval: tick } = g; tick(() => {}, 10);",
      errors: [waitError],
      name: "destructured timer via globalThis alias",
    },
    {
      code: "export const delay = setTimeout;",
      errors: [waitError],
      name: "exported alias of setTimeout",
    },
    {
      code: "const deferred = Promise.withResolvers<string>();",
      errors: [waitError],
      name: "direct Promise.withResolvers",
    },
    {
      code: "const P = globalThis.Promise; const { withResolvers } = P; withResolvers<number>();",
      errors: [waitError],
      name: "destructured Promise.withResolvers via alias",
    },
    {
      code: "const make = Promise.withResolvers.bind(Promise); make<void>();",
      errors: [waitError],
      name: "bound Promise.withResolvers alias",
    },
    {
      code: "export const { withResolvers } = Promise;",
      errors: [waitError],
      name: "exported destructured Promise.withResolvers",
    },
    {
      code: 'await Bun.sleep(10); Bun["sleepSync"](5);',
      errors: [waitError, waitError],
      name: "direct and bracketed Bun.sleep / Bun.sleepSync",
    },
    {
      code: "const runtime = Bun; const { sleep } = runtime; await sleep(10);",
      errors: [waitError],
      name: "destructured Bun.sleep via alias",
    },
    {
      code: "const waits = [10, 20].map(Bun.sleep);",
      errors: [waitError],
      name: "Bun.sleep passed as callback value",
    },
    {
      code: "const pause = new Promise((resolve) => setTimeout(resolve, 10));",
      errors: [promiseTimerError],
      name: "new Promise wrapping setTimeout",
    },
    {
      code: "const delay = setTimeout; const P = Promise; const pause = new P((resolve) => { delay(resolve, 10); });",
      errors: [promiseTimerError],
      name: "aliased Promise and aliased setTimeout",
    },
    {
      code: "const run = (resolve: () => void) => setTimeout(resolve, 5); const pause = new Promise(run);",
      errors: [promiseTimerError],
      name: "new Promise with named timer executor",
    },
    {
      code: 'import { setTimeout as delay } from "node:timers/promises"; await delay(10);',
      errors: [importError],
      name: "static import from node:timers/promises",
    },
    {
      code: 'import * as timers from "timers/promises"; await timers.setTimeout(10);',
      errors: [importError],
      name: "static import from bare timers/promises",
    },
    {
      code: 'export { setTimeout } from "node:timers/promises";',
      errors: [importError],
      name: "re-export from node:timers/promises",
    },
    {
      code: 'const timers = await import("node:timers/promises");',
      errors: [importError],
      name: "dynamic import of node:timers/promises",
    },
    {
      code: 'const timers = require("timers/promises");',
      errors: [importError],
      name: "require of timers/promises",
    },
    {
      code: 'import timers = require("node:timers/promises");',
      errors: [importError],
      name: "TS external module reference to node:timers/promises",
    },
  ],
  valid: [
    'import { Clock, Deferred, Effect, Latch } from "effect"; const wait = Effect.sleep("10 millis");',
    'import type { TimerOptions } from "node:timers"; type TimeoutRef = typeof setTimeout;',
    "const setTimeout = (fn: () => void) => fn(); setTimeout(() => {});",
    "const run = (setInterval: (cb: () => void) => void) => setInterval(() => {});",
    "const Promise = { withResolvers: () => ({}) }; Promise.withResolvers();",
    "const run = (Bun: { sleep: (ms: number) => void }) => Bun.sleep(10);",
    "const run = (globalThis: { setTimeout: () => void }) => globalThis.setTimeout();",
    "const clock = { sleep: (ms: number) => ms }; clock.sleep(10);",
    "const done = new Promise((resolve) => resolve(1));",
    "const signal = AbortSignal.timeout(1000);",
  ],
});
