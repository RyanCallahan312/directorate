import assert from "node:assert/strict";
import { runInThisContext } from "node:vm";

import { Schema, Predicate } from "effect";

interface DesktopModule<Context> {
  exports: { default?: { setup: (ctx: Context) => void } };
}

/** The CommonJS loader shared by the packed entry check and the Desktop driver. */
export const loadDesktopBundle = async <Context>(
  source: string
): Promise<NonNullable<DesktopModule<Context>["exports"]["default"]>> => {
  const modules = {
    "@opencode/plugin/gui": await import("@opencode/plugin/gui"),
    "@opencode/plugin/rpc": await import("@opencode/plugin/rpc"),
    effect: await import("effect"),
  };

  const require = (id: string) => {
    const entry = Object.entries(modules).find(([name]) => name === id);
    assert.ok(
      entry,
      `the GUI bundle requires ${id}, which the app does not provide`
    );

    return entry[1];
  };

  const module: DesktopModule<Context> = {
    exports: {},
  };

  const evaluate: unknown = runInThisContext(
    `(function(exports, require, module) {\n${source}\n})`
  );

  assert.ok(
    Schema.is(
      Schema.declare(
        (
          value
        ): value is (
          exports: typeof module.exports,
          loader: typeof require,
          mod: typeof module
        ) => void => Predicate.isFunction(value)
      )
    )(evaluate)
  );
  evaluate(module.exports, require, module);

  const plugin = module.exports.default;
  assert.ok(
    Predicate.isFunction(plugin?.setup),
    "the GUI bundle provides a plugin setup"
  );

  return plugin;
};
