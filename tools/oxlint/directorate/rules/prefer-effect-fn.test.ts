import { RuleTester } from "oxlint/plugins-dev";

import { preferEffectFnRule } from "./prefer-effect-fn.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const manual = { messageId: "wrapper", suggestions: null };

tester.run("directorate/prefer-effect-fn", preferEffectFnRule, {
  invalid: [
    {
      code: 'import { Effect as Fx } from "effect"; const load = (key: string) => Fx.gen(function* () { return yield* get(key); });',
      errors: [
        {
          messageId: "wrapper",
          suggestions: [
            {
              messageId: "convert",
              output:
                'import { Effect as Fx } from "effect"; const load = Fx.fnUntraced(function*(key: string) { return yield* get(key); });',
            },
          ],
        },
      ],
      output: null,
    },
    {
      code: 'import { gen } from "effect/Effect"; function load(key: string) { return gen(function* () { return key; }); }',
      errors: [manual],
    },
    {
      code: 'import { Effect } from "effect"; const load = function run() { return Effect.gen(function* () { return 1; }); };',
      errors: [manual],
    },
    {
      code: 'import { Effect } from "effect"; const load = (key = next()) => Effect.gen(function* () { return key; });',
      errors: [manual],
    },
    {
      code: 'import { Effect } from "effect"; const load = () => Effect.gen(function* () { return [this, arguments, load()]; });',
      errors: [manual],
    },
    {
      code: 'import { Effect } from "effect"; const load = (key: number) => Effect.gen(function* () { return ++key; });',
      errors: [manual],
    },
    {
      code: 'import { Effect } from "effect"; const load = <A>(key: A) => Effect.gen(function* () { return key; });',
      errors: [manual],
    },
  ],
  valid: [
    'import { Effect } from "effect"; const value = Effect.gen(function* load() { return 1; });',
    'import { Effect } from "effect"; wrap(() => Effect.gen(function* () { return 1; }));',
    'import { Effect } from "effect"; const service = { load() { return Effect.gen(function* () { return 1; }); } };',
    'import { Effect } from "effect"; class Service { load() { return Effect.gen(function* () { return 1; }); } }',
    'import { Effect } from "effect"; const load = <A>() => Effect.gen(function* () { return [] as A[]; });',
    'import { Effect } from "effect"; const load = () => Effect.gen<never, never, number>(function* () { return 1; });',
    'import { Effect } from "effect"; function load(x: number): Effect.Effect<number>; function load(x: number) { return Effect.gen(function* () { return x; }); }',
    'import { Effect } from "effect"; const load = () => { const key = next(); return Effect.gen(function* () { return key; }); };',
    'import { Effect } from "fake-effect"; const load = () => Effect.gen(function* () { return 1; });',
    "function outer(Effect) { const load = () => Effect.gen(function* () { return 1; }); }",
  ],
});
