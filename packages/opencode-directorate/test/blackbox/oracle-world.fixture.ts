import { Effect } from "effect";

import plugin from "../../src/index.ts";

// Reload must reuse this module; a new script must not. Busting only the import
// cache would try to redefine a nonconfigurable process table.
Object.defineProperty(
  globalThis,
  Symbol.for("directorate-oracle-world-fixture"),
  {
    value: Object.freeze({}),
  }
);

if (new URL(import.meta.url).searchParams.has("fail-on-exit")) {
  process.once("exit", () => {
    process.exitCode = 17;
  });
}

let generation = 0;

export default {
  ...plugin,
  effect: (host: Parameters<typeof plugin.effect>[0]) => {
    generation += 1;

    return plugin.effect(host).pipe(
      Effect.andThen(
        host.session.hook("context", (payload) =>
          Effect.sync(() => {
            Object.assign(payload, { oracleFixture: { generation, zero: -0 } });
          })
        )
      ),
      Effect.asVoid
    );
  },
};
