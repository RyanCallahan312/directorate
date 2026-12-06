import { RuleTester } from "oxlint/plugins-dev";

import { noUntypedEffectErrorRule } from "./no-untyped-effect-error.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const failure = { messageId: "failure" };
const annotation = { messageId: "annotation" };

tester.run("directorate/no-untyped-effect-error", noUntypedEffectErrorRule, {
  invalid: [
    {
      code: 'import { Effect as E } from "effect"; const { fail } = E; fail(new Error("failed"));',
      errors: [failure],
    },
    {
      code: 'import * as Fx from "effect/Effect"; Fx.tryPromise({ try: run, catch: (cause) => cause });',
      errors: [failure],
    },
    {
      code: 'import { Effect } from "effect"; Effect.try({ try: run, catch: (cause = fallback) => ready ? cause : new Error("failed") });',
      errors: [failure, failure],
    },
    {
      code: 'import { Effect } from "effect"; const options = { try: run, catch(cause) { if (ready) { const raw = cause; return raw; } return new globalThis.Error("failed"); } }; Effect.try(options);',
      errors: [failure, failure],
    },
    {
      code: 'import type { Effect as Fx } from "effect"; export const load: Fx.Effect<number, (LoadFailed | Error), Scope> = source;',
      errors: [annotation],
    },
    {
      code: 'import type { Effect as E } from "effect/Effect"; type Work = E<number, unknown>; export { type Work };',
      errors: [annotation],
    },
    {
      code: 'import type * as Fx from "effect/Effect"; export function load(): Fx.Effect<number, unknown> { return run(); }',
      errors: [annotation],
    },
  ],
  valid: [
    'import { Effect } from "effect"; export const load = (cause: unknown) => Effect.fail(new LoadFailed({ cause }));',
    'import { Effect } from "effect"; Effect.tryPromise({ try: load, catch: (cause) => new LoadFailed({ cause }) });',
    'import { Effect } from "effect"; Effect.try({ try: load, catch: (cause) => { const fn = () => { return cause; }; return new LoadFailed({ fn }); } });',
    'import { Effect } from "effect"; function run(Error) { return Effect.fail(new Error("typed")); }',
    'import { Effect } from "effect"; function run(Effect) { return Effect.fail(new Error("foreign")); }',
    'import { Effect } from "effect"; type Local = Effect.Effect<number, unknown>; export const load: Effect.Effect<unknown, LoadFailed, unknown> = source;',
    'import { Effect } from "effect"; export function load() { const value: Effect.Effect<number, unknown> = run(); return decode(value); }',
    'import type { Effect } from "effect"; class Error extends LoadFailed {} export const load: Effect.Effect<number, Error> = run();',
  ],
});
