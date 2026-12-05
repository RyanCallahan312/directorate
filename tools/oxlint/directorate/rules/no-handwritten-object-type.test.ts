import { RuleTester } from "oxlint/plugins-dev";

import { noHandwrittenObjectTypeRule } from "./no-handwritten-object-type.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const error = { messageId: "handwrittenObjectType" };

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
    ],
    valid: [
      'export class Seal extends Schema.Class<Seal, { readonly brand: unique symbol }>("Seal")({}) {}',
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
    ],
  }
);
