import { RuleTester } from "oxlint/plugins-dev";

import { noHandwrittenObjectTypeRule } from "./no-handwritten-object-type.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const error = { messageId: "handwrittenObjectType" };
const mutable = { messageId: "mutablePrivateMember" };

tester.run(
  "directorate/no-handwritten-object-type",
  noHandwrittenObjectTypeRule,
  {
    invalid: [
      {
        code: "export const open = (input: { repo: string; mode?: string }) => input.repo;",
        errors: [error],
        name: "exported option bag parameter",
      },
      {
        code: "export type Reader = { key: string; owner: boolean };",
        errors: [error],
        name: "exported type alias of an object shape",
      },
      {
        code: "export interface Reader { key: string }",
        errors: [error],
        name: "exported data interface",
      },
      {
        code: "interface Reader { key: string } export type { Reader };",
        errors: [error],
        name: "re-exported data interface",
      },
      {
        code: "const open = (input: { repo: string }) => input.repo; export { open };",
        errors: [error],
        name: "re-exported function with handwritten object parameter",
      },
      {
        code: "export interface Context { scope: string; load: () => void }",
        errors: [error],
        name: "exported mixed bag of data and functions",
      },
      {
        code: "export const launches = new Map<string, { parent: string }>();",
        errors: [error],
        name: "exported type argument",
      },
      {
        code: "export type Empty = {};",
        errors: [error],
        name: "exported empty shape",
      },
      {
        code: "export const wrap = <A>(value: A, options: { strict: boolean }) => value;",
        errors: [error],
        name: "exported shape that names no type parameter in a generic function",
      },
      {
        code: "type Hidden = { readonly id: string }; type Alias = Hidden; export type Public = Alias;",
        errors: [error],
        name: "transitive alias indirection, even when the data is readonly",
      },
      {
        code: "interface Hidden { readonly id: string } export interface Public extends Hidden { get(): void }",
        errors: [error],
        name: "data inherited by an exported function bag",
      },
      {
        code: "type Msg = { readonly id: string }; export interface Port { send(msg: Msg): { readonly sent: boolean } }",
        errors: [error, error],
        name: "function bag exposes handwritten arguments and results",
      },
      {
        code: "type Reader = () => { readonly id: string }; export interface Port { readonly read: Reader }",
        errors: [error],
        name: "aliased function members expose their result",
      },
      {
        code: 'import { Effect as E } from "effect"; export const run = E.fn("run")(function* run(msg: { readonly id: string }) { return msg.id; });',
        errors: [error],
        name: "an Effect.fn definition exposes its generator parameters",
      },
      {
        code: "const fn = (msg: { readonly id: string }) => msg.id; export const send = fn;",
        errors: [error],
        name: "exported value alias exposes local function signature",
      },
      {
        code: "export type Revision<T> = { readonly out: T; readonly id: string };",
        errors: [error],
        name: "one generic slot cannot exempt another data member",
      },
      {
        code: 'export type Revision<T> = { readonly T: "T" };',
        errors: [error],
        name: "a property name or string is not a bound type reference",
      },
      {
        code: "export type Data = { readonly id: string | (<T>() => T) };",
        errors: [error],
        name: "a binder in a property's type does not make the object generic",
      },
      {
        code: "export type Data<T> = { readonly id: string | (<T>() => T) };",
        errors: [error],
        name: "a nested function binder is not the surrounding type parameter",
      },
      {
        code: "export type FakeBrand = { readonly brand: unique symbol };",
        errors: [error],
        name: "brand text outside a Schema class position",
      },
      {
        code: 'import { Schema } from "effect"; export class Seal extends Schema.Class<{ readonly brand: unique symbol }, Seal>("Seal")({}) {}',
        errors: [error],
        name: "brand in the wrong Schema class type argument",
      },
      {
        code: 'import { Schema } from "elsewhere"; export class Seal extends Schema.Class<Seal, { readonly brand: unique symbol }>("Seal")({}) {}',
        errors: [error],
        name: "unrelated Schema owner",
      },
      {
        code: "type Local = { readonly id: string; retries: number };",
        errors: [mutable],
        name: "private data members must be readonly",
      },
    ],
    valid: [
      'import { Schema as S } from "effect"; export class Seal extends S.Class<Seal, { /* nominal */ readonly brand: unique symbol }>("Seal")({}) {}',
      'import * as S from "effect/Schema"; class Seal extends S.TaggedError<Seal, { readonly brand: unique symbol }>()("Seal", {}) {}',
      'import { Class } from "effect/Schema"; export class Seal extends Class<Seal, { readonly "brand": unique symbol }>("Seal")({}) {}',
      "export type Revision<A> = typeof RevisedSchema.Type & { readonly out: A };",
      "export interface DialogChoice<V> { readonly value: V }",
      "export const pick = <V>(options: { current?: V; choices: readonly V[] }) => options.current;",
      "export interface Dialogs { prompt(title: string): void; confirm: (title: string) => boolean }",
      "export class ActiveSeal extends Context.Service<ActiveSeal, { readonly active: (id: string) => void }>()('x') {}",
      "export type Reader = typeof ReaderSchema.Type;",
      "export type Pins = Pick<typeof Containment.Type, 'id' | 'repo'>;",
      "export type Backend = ReturnType<typeof backend>;",
      "export const read = (key: string, owner: boolean) => key;",
      "type LocalPair = { readonly key: string; readonly owner: boolean };",
      "interface LocalState { readonly pending: number }",
      "const helper = (opts: { readonly quiet: boolean }) => opts.quiet;",
      "const launches = new Map<string, { readonly parent: string }>();",
      "export function publicFn(id: string) { const temp: { readonly id: string } = { id }; return temp.id; }",
      "export const publicFn = () => values.map((local: { readonly id: string }) => local.id);",
      "export const singleton = build(() => ({ id: 'one' }) satisfies { readonly id: string });",
      'import { Effect } from "effect"; export const run = Effect.fn("run")(function* () { return { id: "one" }; }, (effect: Effect.Effect<{ readonly id: string }>) => Effect.asVoid(effect));',
      "type T = { readonly id: string }; export type Generic<T> = { readonly out: T };",
      "export class Public { private method(x: { readonly id: string }) { return x.id; } }",
    ],
  }
);
