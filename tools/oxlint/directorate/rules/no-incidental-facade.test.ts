import { fileURLToPath } from "node:url";

import { RuleTester } from "oxlint/plugins-dev";

import { noIncidentalFacadeRule } from "./no-incidental-facade.ts";
import { packageRoot } from "./source-paths.ts";

const tester = new RuleTester({
  cwd: fileURLToPath(packageRoot),
  languageOptions: { parserOptions: { lang: "ts" } },
});

const facade = [{ messageId: "facade" }];
const wildcard = [{ messageId: "wildcard" }];
const wrapper = [{ messageId: "wrapper" }];
const incidental = "src/dispatch/forwarded.ts";
const namedExport = 'export { value } from "./owned.ts";';

tester.run("directorate/no-incidental-facade", noIncidentalFacadeRule, {
  invalid: [
    {
      code: 'export * from "./owned.ts";',
      errors: wildcard,
      filename: "src/dispatch/dispatch.ts",
    },
    {
      code: 'export * as roles from "./owned.ts";',
      errors: wildcard,
      filename: "src/platform/claims.ts",
    },
    {
      code: 'export type * from "./owned.ts";',
      errors: wildcard,
      filename: "src/review/binding.ts",
    },
    { code: namedExport, errors: facade, filename: incidental },
    {
      code: `export {}; ${namedExport}`,
      errors: facade,
      filename: incidental,
    },
    {
      code: 'export * from "./owned.ts";',
      errors: facade,
      filename: "src/unknown/unknown.ts",
    },
    {
      code: 'import type { Row } from "./owned.ts"; import request from "./request.ts"; export type { Row }; export default request;',
      errors: facade,
      filename: incidental,
    },
    {
      code: 'import type * as Owned from "./owned.ts"; export type Row = Owned.Row;',
      errors: facade,
      filename: incidental,
    },
    {
      code: 'import * as api from "./owned.ts"; const { run } = api; export { run as execute };',
      errors: facade,
      filename: incidental,
    },
    {
      code: 'import { run } from "./owned.ts"; export function execute(value: string) { return run(value); }',
      errors: wrapper,
      filename: incidental,
    },
    {
      code: 'import { run } from "./owned.ts"; export function execute(value: string) { run(value); }',
      errors: wrapper,
      filename: incidental,
    },
    {
      code: 'import * as api from "./owned.ts"; export const execute = (...values: string[]) => api.run(...values);',
      errors: wrapper,
      filename: incidental,
    },
    {
      code: 'import { run } from "./owned.ts"; const execute = (value: string) => run(value); export { execute as dispatch };',
      errors: wrapper,
      filename: incidental,
    },
    {
      code: "const run = (value: number) => value + 1; export default (value: number) => run(value);",
      errors: wrapper,
      filename: incidental,
    },
    {
      code: 'import { run } from "./owned.ts"; export const limit = 5; export const launch = () => run();',
      errors: wrapper,
      filename: incidental,
    },
  ],
  valid: [
    { code: namedExport, filename: "src/seal/seal.ts" },
    { code: namedExport, filename: "src/platform/host.ts" },
    { code: namedExport, filename: "src/review/binding.ts" },
    { code: namedExport, filename: "src/records/lease.ts" },
    { code: namedExport, filename: "src/rpc.ts" },
    { code: namedExport, filename: "test/fixture.ts" },
    {
      code: 'import { run } from "./owned.ts"; export const execute = (arg: string) => run(arg);',
      filename: "src/platform/station.ts",
    },
    {
      code: 'import { run } from "./owned.ts"; export const execute = (arg: string) => run(arg.trim());',
      filename: incidental,
    },
    {
      code: 'import { run } from "./owned.ts"; export const execute = (left: string, right: string) => run(right, left);',
      filename: incidental,
    },
    {
      code: 'import { run } from "./owned.ts"; export const execute = (arg = "default") => run(arg);',
      filename: incidental,
    },
    {
      code: 'import { run } from "./owned.ts"; export function execute(arg: string) { audit(arg); return run(arg); }',
      filename: incidental,
    },
    {
      code: "export const execute = (handler: { run: () => number }) => handler.run();",
      filename: incidental,
    },
    {
      code: "export function execute(value: number): number { return execute(value); }",
      filename: incidental,
    },
    {
      code: `${namedExport} export const limit = 5;`,
      filename: incidental,
    },
    {
      code: `import "./setup.ts"; ${namedExport}`,
      filename: incidental,
    },
  ],
});
