import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

import { Schema } from "effect";

const imported = Schema.decodeUnknownSync(
  Schema.Struct({ __inventory: Schema.Unknown })
);

/**
 * Inspect a named, private declaration without adding a production export.
 * The queried module copy is never returned to product code, and the hook only serves that exact URL.
 */
export const inspectPrivate = async <T>(
  module: URL,
  name: string,
  isDeclaration: (value: unknown) => value is T
): Promise<T> => {
  const original = readFileSync(module, "utf-8");
  const target = new URL(module);

  target.searchParams.set("arbitrary-inventory", name);

  const hook = registerHooks({
    load(url, context, next) {
      return url === target.href
        ? {
            format: "module-typescript",
            shortCircuit: true,
            source: `${original}\nexport { ${name} as __inventory };`,
          }
        : next(url, context);
    },
  });

  try {
    const inspected: unknown = await import(target.href);
    const declaration = imported(inspected).__inventory;

    assert.ok(isDeclaration(declaration), `${target}`);

    return declaration;
  } finally {
    hook.deregister();
  }
};
