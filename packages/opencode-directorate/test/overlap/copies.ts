import assert from "node:assert/strict";
import { registerHooks } from "node:module";

import type * as Entry from "../../src/index.ts";

const loadCandidate = async (entry: URL) => {
  const plugin: typeof Entry = await import(entry.href);
  const { Claims, claimKey } = await import("../../src/platform/claims.ts");

  const { processLock } =
    await import("../../src/platform/mailroom/permits.ts");

  const { oweEvent, takeOwed } =
    await import("../../src/platform/owed-events.ts");

  return {
    activate: plugin.default.effect,
    claims: { Claims, claimKey },
    oweEvent,
    processLock,
    takeOwed,
  };
};

// These paths and export names describe v0.2.0 (and the sem-base admission tag), not the current source layout.
const loadReference = async (entry: URL): Promise<Copy> => {
  const fromEntry = (relative: string) => new URL(relative, entry).href;
  const plugin: typeof Entry = await import(entry.href);
  const claims: Copy["claims"] = await import(fromEntry("platform/claims.ts"));

  const { processLock }: { processLock: Copy["processLock"] } = await import(
    fromEntry("platform/keyed-lock.ts")
  );

  const {
    oweEvent,
    takeOwed,
  }: {
    oweEvent: Copy["oweEvent"];
    takeOwed: Copy["takeOwed"];
  } = await import(fromEntry("platform/station.ts"));

  return {
    activate: plugin.default.effect,
    claims,
    oweEvent,
    processLock,
    takeOwed,
  };
};

export type Copy = Awaited<ReturnType<typeof loadCandidate>>;

export const loadCopies = async (
  candidate: URL,
  reference: URL,
  referenceFirst: boolean
) => {
  const [first, second] = referenceFirst
    ? [reference, candidate]
    : [candidate, reference];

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
    const a = await (referenceFirst
      ? loadReference(first)
      : loadCandidate(first));

    const b = await (referenceFirst
      ? loadCandidate(second)
      : loadReference(second));

    assert.notEqual(a.activate, b.activate, "two real plugin entrypoints");
    assert.notEqual(a.oweEvent, b.oweEvent, "two real owed-event writers");
    assert.notEqual(a.takeOwed, b.takeOwed, "two real owed-event readers");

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
