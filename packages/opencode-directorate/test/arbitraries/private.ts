import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath } from "node:url";

import { Schema } from "effect";

const imported = Schema.decodeUnknownSync(
  Schema.Struct({ __inventory: Schema.Unknown })
);

export const privateCodecNames = {
  bindingIntent: "IntentJson",
  exportManifest: "ExportManifest",
  handover: "WriterHandoverText",
  journal: "PendingCommit",
  lease: "StoredLease",
} as const;

const privateDeclarations = Object.values(privateCodecNames).map((name) => ({
  name,
  pattern: new RegExp(`^(?:export\\s+)?const\\s+${name}\\b`, "mu"),
}));

export const privateDeclarationsIn = (source: string) =>
  privateDeclarations.flatMap(({ name, pattern }) =>
    pattern.test(source) ? [name] : []
  );

interface BunRuntimePlugin {
  readonly plugin: (spec: {
    readonly name: string;
    readonly setup: (build: {
      readonly onResolve: (
        opts: { readonly filter: RegExp },
        cb: (args: { readonly path: string }) => {
          readonly namespace: string;
          readonly path: string;
        }
      ) => void;
      readonly onLoad: (
        opts: { readonly filter: RegExp },
        cb: () => { readonly contents: string; readonly loader: "ts" }
      ) => void;
    }) => void;
  }) => void;
}

const bunRuntime = (): BunRuntimePlugin | undefined => {
  // SAFETY: optional runtime feature property present only under Bun.
  const host = globalThis as { readonly Bun?: BunRuntimePlugin };

  return host.Bun;
};

let inspectSeq = 0;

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
  const bun = bunRuntime();

  if (bun !== undefined) {
    inspectSeq += 1;
    const tag = `__inspect_${name}_${inspectSeq}.ts`;
    const virtualPath = `${fileURLToPath(module)}.${tag}`;
    const filter = new RegExp(`${tag.replaceAll(".", "\\.")}$`, "u");

    bun.plugin({
      name: `inspect-private-${inspectSeq}`,
      setup(build) {
        build.onResolve({ filter }, (args) => ({
          namespace: "file",
          path: args.path,
        }));
        build.onLoad({ filter }, () => ({
          contents: `${original}\nexport { ${name} as __inventory };`,
          loader: "ts",
        }));
      },
    });

    const inspected: unknown = await import(virtualPath);
    const declaration = imported(inspected).__inventory;

    assert.ok(isDeclaration(declaration), `${virtualPath}`);

    return declaration;
  }

  const target = new URL(module);
  target.searchParams.set("arbitrary-inventory", name);

  const hook = nodeModule.registerHooks({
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
