import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect } from "effect";
import type { Context, Layer } from "effect";

import type * as Entry from "../../src/index.ts";
import type { claimKey as claimKeyOf } from "../../src/platform/claims.ts";
import type { ProcessClaims } from "../process-claims.ts";
import { releasePin } from "../release-pin.ts";

const loadCandidate = async (entry: URL) => {
  const plugin: typeof Entry = await import(entry.href);
  const { claimKey } = await import("../../src/platform/claims.ts");

  const { processClaims, writerCapabilities } =
    await import("../process-claims.ts");

  const { processLock } =
    await import("../../src/platform/mailroom/permits.ts");

  const { oweEvent, takeOwed } =
    await import("../../src/platform/owed-events.ts");

  return {
    activate: plugin.default.effect,
    claims: {
      claimKey,
      open: processClaims.pipe(Effect.provide(writerCapabilities)),
    },
    oweEvent,
    processLock,
    takeOwed,
  };
};

// These paths describe the source layout from release-pin.ts. Drop the adapter when that layout expires.
const loadReference = async (entry: URL): Promise<ReferenceCopy> => {
  const fromEntry = (relative: string) => new URL(relative, entry).href;
  const plugin: typeof Entry = await import(entry.href);
  const claims: ReferenceClaims = await import(fromEntry("platform/claims.ts"));

  const { processLock }: { processLock: CandidateCopy["processLock"] } =
    await import(fromEntry("platform/keyed-lock.ts"));

  const {
    oweEvent,
    takeOwed,
  }: {
    oweEvent: CandidateCopy["oweEvent"];
    takeOwed: CandidateCopy["takeOwed"];
  } = await import(fromEntry("platform/station.ts"));

  return {
    activate: plugin.default.effect,
    claims,
    oweEvent,
    processLock,
    takeOwed,
  };
};

interface ReferenceClaims {
  readonly Claims: Context.Key<ProcessClaims, ProcessClaims> & {
    readonly layer: Layer.Layer<ProcessClaims>;
  };
  readonly claimKey: typeof claimKeyOf;
}

type CandidateCopy = Awaited<ReturnType<typeof loadCandidate>>;

type ReferenceCopy = Omit<CandidateCopy, "claims"> & {
  claims: ReferenceClaims;
};

export type Copy = CandidateCopy | ReferenceCopy;

const scanDependencies = (entry: URL) => {
  const rootUrl = new URL(".", entry).href;
  const dependencies = new Map<string, string>();
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const visited = new Set<string>();
  const queue = [fileURLToPath(entry)];

  while (queue.length > 0) {
    const file = queue.pop();

    if (file === undefined || visited.has(file)) {
      continue;
    }

    visited.add(file);

    for (const imp of transpiler.scanImports(readFileSync(file, "utf-8"))) {
      if (imp.kind === "import-statement" || imp.kind === "dynamic-import") {
        const specifier = imp.path;

        if (specifier.startsWith(".")) {
          const resolved = Bun.resolveSync(specifier, path.dirname(file));

          if (pathToFileURL(resolved).href.startsWith(rootUrl)) {
            queue.push(resolved);
          }
        } else if (!specifier.includes(":") && !specifier.startsWith("/")) {
          const targetUrl = pathToFileURL(
            Bun.resolveSync(specifier, path.dirname(file))
          ).href;

          const previous = dependencies.get(specifier);
          assert.ok(
            previous === undefined || previous === targetUrl,
            `${specifier} resolved to two runtimes in one copy`
          );
          dependencies.set(specifier, targetUrl);
        }
      }
    }
  }

  return dependencies;
};

const checkHostRuntime = (candidate: URL, reference: URL) => {
  for (const name of ["@opencode/plugin", "@opencode/schema"]) {
    const resolve = (entry: URL) =>
      Bun.resolveSync(
        `${name}/package.json`,
        fileURLToPath(new URL(".", entry))
      );

    const manifest = resolve(candidate);
    assert.equal(resolve(reference), manifest, `both copies use one ${name}`);
    const { version } = JSON.parse(readFileSync(manifest, "utf-8"));
    assert.equal(
      version,
      releasePin.opencode,
      `${name} supports the pinned release`
    );
  }
};

export const loadCopies = async <A>(
  candidate: URL,
  reference: URL,
  referenceFirst: boolean,
  betweenImports: (first: URL) => Promise<A>
) => {
  const [first, second] = referenceFirst
    ? [reference, candidate]
    : [candidate, reference];

  checkHostRuntime(candidate, reference);
  const firstDependencies = scanDependencies(first);
  const secondDependencies = scanDependencies(second);

  const a = await (referenceFirst
    ? loadReference(first)
    : loadCandidate(first));

  const observed = await betweenImports(first);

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

  return [a, b, observed] as const;
};
