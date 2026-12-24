import assert from "node:assert/strict";
import { runInThisContext } from "node:vm";

import { Schema, Predicate } from "effect";

export interface DesktopBundleContext {
  readonly AddCommand: (command: {
    readonly id: string;
    readonly run: () => Promise<void>;
    readonly slash?: { readonly name: string };
  }) => void;
  readonly Disposing: {
    readonly Connect: (stop: () => void) => void;
  };
  readonly GetService?: (name: never) => object;
}

interface DesktopModule {
  exports: { setup: ((ctx: DesktopBundleContext) => void) | undefined };
}

/** The CommonJS loader shared by the packed entry check and the Desktop driver. */
export const loadDesktopBundle = async (
  source: string
): Promise<{ readonly setup: (ctx: DesktopBundleContext) => void }> => {
  const modules = {
    "@opencode/plugin": {
      defineWindow: (setup: (ctx: DesktopBundleContext) => void) => ({ setup }),
    },
  };

  const require = (id: string) => {
    const entry = Object.entries(modules).find(([name]) => name === id);
    assert.ok(
      entry,
      `the GUI bundle requires ${id}, which the app does not provide`
    );

    return entry[1];
  };

  const module: DesktopModule = {
    exports: { setup: undefined },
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

  const plugin = module.exports;
  assert.ok(
    Predicate.isFunction(plugin?.setup),
    "the GUI bundle provides a plugin setup"
  );

  return await Promise.resolve({ setup: plugin.setup });
};
