import assert from "node:assert/strict";
import { registerHooks } from "node:module";

import type * as Entry from "../../src/index.ts";
import type * as Claims from "../../src/platform/claims.ts";
import type * as Locks from "../../src/platform/keyed-lock.ts";
import type * as Mailroom from "../../src/platform/mailroom.ts";
import type * as Station from "../../src/platform/station.ts";

const load = async (entry: URL) => {
  const fromEntry = (relative: string) => new URL(relative, entry).href;
  const plugin: typeof Entry = await import(entry.href);
  const claims: typeof Claims = await import(fromEntry("platform/claims.ts"));
  const locks: typeof Locks = await import(fromEntry("platform/keyed-lock.ts"));

  const mailroom: typeof Mailroom = await import(
    fromEntry("platform/mailroom.ts")
  );

  const station: typeof Station = await import(
    fromEntry("platform/station.ts")
  );

  return { activate: plugin.default.effect, claims, locks, mailroom, station };
};

export type Copy = Awaited<ReturnType<typeof load>>;

export const loadCopies = async (first: URL, second: URL) => {
  const firstRoot = new URL(".", first).href;
  const secondRoot = new URL(".", second).href;
  const firstDependencies = new Map<string, string>();
  const secondDependencies = new Map<string, string>();

  // Capture actual ESM resolutions, not the declared package versions or the paths a CJS resolver would choose.
  const hook = registerHooks({
    resolve(specifier, context, resolve) {
      const resolved = resolve(specifier, context);
      const parent = context.parentURL ?? "";
      let dependencies: Map<string, string> | undefined;

      if (parent.startsWith(firstRoot)) {
        dependencies = firstDependencies;
      } else if (parent.startsWith(secondRoot)) {
        dependencies = secondDependencies;
      }

      if (
        dependencies &&
        !specifier.startsWith(".") &&
        !specifier.includes(":") &&
        !specifier.startsWith("/")
      ) {
        const previous = dependencies.get(specifier);
        assert.ok(
          previous === undefined || previous === resolved.url,
          `${specifier} resolved to two runtimes in one copy`
        );
        dependencies.set(specifier, resolved.url);
      }

      return resolved;
    },
  });

  try {
    const a = await load(first);
    const b = await load(second);

    assert.notEqual(a.activate, b.activate, "two real plugin entrypoints");
    assert.notEqual(
      a.claims.ClaimHolder,
      b.claims.ClaimHolder,
      "the entries do not re-export one copy of Directorate's own code"
    );

    for (const specifier of [
      "effect",
      "xstate",
      "@xstate/effect",
      "@opencode/plugin/effect",
      "@opencode/schema/session-message",
    ]) {
      assert.ok(firstDependencies.has(specifier), `first loads ${specifier}`);
      assert.ok(secondDependencies.has(specifier), `second loads ${specifier}`);
    }

    for (const [specifier, target] of firstDependencies) {
      if (secondDependencies.has(specifier)) {
        assert.equal(secondDependencies.get(specifier), target, specifier);
      }
    }

    return [a, b] as const;
  } finally {
    hook.deregister();
  }
};
