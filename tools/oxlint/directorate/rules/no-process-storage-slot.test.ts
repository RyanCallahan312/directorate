import { RuleTester } from "oxlint/plugins-dev";

import { noProcessStorageSlotRule } from "./no-process-storage-slot.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const slotError = { messageId: "symbolSlot" };
const mutationError = { messageId: "processMutation" };

tester.run("directorate/no-process-storage-slot", noProcessStorageSlotRule, {
  invalid: [
    {
      code: 'const SLOT = Symbol.for("directorate/slot"); (process as Record<symbol, unknown>)[SLOT] = 1;',
      errors: [slotError],
      name: "Symbol.for slot on ambient process",
    },
    {
      code: 'const KEY = Symbol("slot"); const v = process[KEY];',
      errors: [slotError],
      name: "Symbol slot read on ambient process",
    },
    {
      code: 'import proc from "node:process"; const KEY = Symbol.for("k"); proc[KEY] = true;',
      errors: [slotError],
      name: "Symbol.for slot on default-imported node:process",
    },
    {
      code: 'import * as proc from "process"; const symFor = Symbol.for; const k = symFor("k"); delete proc[k];',
      errors: [slotError],
      name: "aliased Symbol.for slot on namespace-imported process",
    },
    {
      code: 'const { process: p } = globalThis; const { for: sym } = Symbol; p[sym("k")] = 1;',
      errors: [slotError],
      name: "destructured process and Symbol.for",
    },
    {
      code: 'import { SLOT } from "./slot.ts"; const value = (process as Record<symbol, unknown>)[SLOT];',
      errors: [slotError],
      name: "imported slot accessed via Record<symbol, ...> assertion on process",
    },
    {
      code: "const read = (key: symbol) => process[key];",
      errors: [slotError],
      name: "symbol-typed parameter indexing process",
    },
    {
      code: 'const KEY = Symbol.for("slot"); const { [KEY]: stored } = process;',
      errors: [slotError],
      name: "computed Symbol destructuring from process",
    },
    {
      code: 'const KEY = Symbol.for("slot"); const present = KEY in process;',
      errors: [slotError],
      name: "Symbol `in` probe on process",
    },
    {
      code: 'Object.defineProperty(process, "slot", { value: 1 });',
      errors: [mutationError],
      name: "Object.defineProperty on ambient process",
    },
    {
      code: 'import proc from "node:process"; Object.defineProperties(proc, { slot: { value: 1 } });',
      errors: [mutationError],
      name: "Object.defineProperties on imported node:process",
    },
    {
      code: 'Reflect.set(process, "slot", 1);',
      errors: [mutationError],
      name: "Reflect.set on ambient process",
    },
    {
      code: 'import proc from "process"; const { set } = Reflect; set(proc, "slot", 1);',
      errors: [mutationError],
      name: "destructured Reflect.set on imported process",
    },
    {
      code: 'const define = Object.defineProperty; const p = globalThis.process; define.call(Object, p, "slot", { value: 1 });',
      errors: [mutationError],
      name: "aliased Object.defineProperty.call on globalThis.process",
    },
    {
      code: 'Reflect.defineProperty(process, Symbol.for("slot"), { value: 1 });',
      errors: [mutationError],
      name: "Reflect.defineProperty on ambient process",
    },
    {
      code: 'const KEY = Symbol.for("slot"); Reflect.deleteProperty(process, KEY);',
      errors: [slotError],
      name: "Reflect.deleteProperty with Symbol key on process",
    },
  ],
  valid: [
    'const home = process.env.HOME; const value = process.env["PATH"];',
    'import proc from "node:process"; const pid = proc.pid; proc.exitCode = 0;',
    'const KEY = Symbol.for("slot"); const bag: Record<symbol, number> = {}; bag[KEY] = 1;',
    'Object.defineProperty(target, "gen", { value: 1 });',
    'Reflect.set(target, "field", 2);',
    'const KEY = Symbol.for("slot"); const read = (process: Record<symbol, unknown>) => process[KEY];',
    'const Object = { defineProperty: () => {} }; Object.defineProperty(process, "x", {});',
    'const Reflect = { set: () => true }; Reflect.set(process, "x", 1);',
    'const Symbol = { for: () => "env" }; const env = process[Symbol.for("env")];',
  ],
});
