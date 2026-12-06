import { RuleTester } from "oxlint/plugins-dev";

import { noNameComparisonRule } from "./no-name-comparison.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const error = { messageId: "nameComparison" };

tester.run("directorate/no-name-comparison", noNameComparisonRule, {
  invalid: [
    {
      code: 'const done = entry.status === "confirmed";',
      errors: [error],
      name: "strict equality with a name",
    },
    {
      code: 'const open = "open" !== entry.status;',
      errors: [error],
      name: "name on the left",
    },
    {
      code: "const done = phase === `locked`;",
      errors: [error],
      name: "expression-free template",
    },
    {
      code: 'const created = event.type == "session.created";',
      errors: [error],
      name: "loose equality with a dotted name",
    },
    {
      code: 'switch (mode) { case "code-quality": break; default: break; }',
      errors: [error],
      name: "switch case",
    },
    {
      code: 'const stops = ["pause", "stop"].includes(action);',
      errors: [error],
      name: "membership in an array of names",
    },
    {
      code: 'import { Brand } from "effect"; function define(Brand: Fake) { return Brand.make((x) => x === "owned"); }',
      errors: [error],
      name: "shadowed Effect namespace",
    },
    {
      code: 'import { makeFilter } from "elsewhere"; makeFilter((x) => x === "owned");',
      errors: [error],
      name: "unrelated imported makeFilter",
    },
    {
      code: 'import { Schema } from "effect"; let filter = Schema.makeFilter; filter = other; filter((x) => x === "owned");',
      errors: [error],
      name: "reassigned alias",
    },
    {
      code: 'import { makeFilter } from "effect/Schema"; makeFilter(validate, () => value === "owned");',
      errors: [error],
      name: "function in a non-predicate argument",
    },
    {
      code: 'import { Brand } from "effect"; Brand.make((x) => (y) => x === "owned" && ["left", "right"].includes(y));',
      errors: [error, error],
      name: "returned callback is a separate executable function",
    },
    {
      code: 'import { Brand } from "effect"; Brand.make((x) => { function helper() { switch (x) { case "owned": return true; } } return helper(); });',
      errors: [error],
      name: "nested function declaration is not the predicate",
    },
  ],
  valid: [
    'const blank = text === "";',
    'const up = rel === "..";',
    'const posix = sep !== "/";',
    'const binary = line === "GIT binary patch";',
    'const link = mode === "120000";',
    "const same = a === b;",
    // oxlint-disable-next-line no-template-curly-in-string -- the rule under test reads this source text
    "const tagged = name === `${prefix}-x`;",
    "const done = isConfirmed(entry);",
    "const moved = Moved.is(outcome);",
    'import { Brand } from "effect"; const Moved = Brand.make<Moved>((value) => value === "moved");',
    'import { Brand as B } from "effect"; const Active = B.make<Active>((value) => ["normal", "drain"].includes(value));',
    'import * as Effect from "effect"; const validMode = Effect.Schema.makeFilter((value: string) => value !== "none");',
    'import * as S from "effect/Schema"; const { makeFilter: filter } = S; filter((value) => value !== "none");',
    'import { makeFilter as check } from "effect/Schema"; const alias = check; alias(((value) => value !== "none") satisfies Filter);',
    'import { make as brand } from "effect/Brand"; brand(function (value) { switch (value) { case "move": return true; default: return false; } });',
    'const picked = Match.value(event).pipe(Match.when({ type: "idle" }, () => 1), Match.orElse(() => 0));',
    'const isLocked = Schema.is(PhaseSchema.pick(["locked"]));',
    'const found = ["a", other].includes(x);',
    "switch (count) { case 1: break; default: break; }",
  ],
});
