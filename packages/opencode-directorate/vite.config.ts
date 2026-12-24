import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { gui } from "@opencode/plugin/gui/vite";
import { defineConfig } from "vite";
import type { Plugin } from "vite";

const packageRoot = fileURLToPath(new URL(".", import.meta.url));

export const TUI_ALLOWED_EXTERNALS: ReadonlySet<string> = new Set([
  "@opencode/plugin/rpc",
  "effect",
]);

export const GUI_ALLOWED_EXTERNALS: ReadonlySet<string> = new Set([
  "@opencode/plugin/gui",
  "@opencode/plugin/rpc",
  "effect",
]);

const FORBIDDEN_INLINED_PACKAGES: ReadonlySet<string> = new Set([
  "@effect/platform-node",
  "@effect/platform-node-shared",
  "@opencode/ai",
  "@opencode/client",
  "@opencode/plugin",
  "@opencode/protocol",
  "@opencode/schema",
  "@opencode/util",
  "@xstate/effect",
  "xstate",
]);

const SERVER_SLICES = new Set([
  "agents",
  "dispatch",
  "ledger",
  "platform",
  "records",
  "report",
  "review",
  "seal",
  "settings",
]);

const FORBIDDEN_SRC_PREFIXES = [
  "records/",
  "report/",
  "platform/claims/",
  "platform/git/",
  "platform/host/",
  "platform/mailroom/",
  "platform/pump/",
  "platform/station/",
  "review/binding/",
  "review/effect/",
  "review/lifecycle/",
  "review/machine/",
  "review/observer/",
  "dispatch/machine/",
] as const;

const FORBIDDEN_SRC_FILES: ReadonlySet<string> = new Set([
  "agents/access.ts",
  "agents/permission-policy.ts",
  "agents/registration.ts",
  "composition.ts",
  "dispatch/launch.ts",
  "dispatch/panel.ts",
  "dispatch/post.ts",
  "dispatch/session-evidence.ts",
  "dispatch/settlement.ts",
  "index.ts",
  "platform/claims.ts",
  "platform/command.ts",
  "platform/git.ts",
  "platform/hash.ts",
  "platform/host.ts",
  "platform/mailroom.ts",
  "platform/permits.ts",
  "platform/process-identity.ts",
  "platform/station.ts",
  "review/active-seal.ts",
  "review/binding.ts",
  "review/bureau.ts",
  "review/capture.ts",
  "review/command.ts",
  "review/door-access.ts",
  "review/door.ts",
  "review/observation.ts",
  "review/tools.ts",
  "review/writer-office.ts",
  "seal/capture-paths.ts",
  "seal/capture.ts",
  "seal/content.ts",
  "seal/diff.ts",
  "seal/door.ts",
  "seal/freshness.ts",
  "seal/history.ts",
  "seal/session-routing.ts",
  "seal/sessions.ts",
  "seal/target-resolution.ts",
  "seal/tools.ts",
  "settings/configure.ts",
  "settings/store.ts",
]);

const normalizeId = (id: string) =>
  id.replace(/[?#].*$/u, "").replaceAll("\\", "/");

const packageNameFromNodeModules = (id: string) =>
  /.*(?:^|\/)node_modules\/(?<pkg>@[^/]+\/[^/]+|[^/]+)(?:\/|$)/u.exec(id)
    ?.groups?.["pkg"];

const barePackageName = (id: string) =>
  /^(?<pkg>@[^/]+\/[^/]+|[^./][^/]*)(?:\/|$)/u.exec(id)?.groups?.["pkg"];

const isSliceEntry = (rel: string) => {
  const parts = rel.split("/");

  return (
    parts.length === 2 &&
    SERVER_SLICES.has(parts[0] ?? "") &&
    parts[1] === `${parts[0]}.ts`
  );
};

const classifyForbiddenModule = (
  id: string,
  srcRoot: string
): string | undefined => {
  if (id === "" || id.startsWith("\0")) {
    return undefined;
  }

  const clean = normalizeId(id);

  if (clean.startsWith("node:") || isBuiltin(clean)) {
    return `Node builtin "${clean}"`;
  }

  const nodeModulesPkg = packageNameFromNodeModules(clean);

  if (
    nodeModulesPkg !== undefined &&
    FORBIDDEN_INLINED_PACKAGES.has(nodeModulesPkg)
  ) {
    return `server package "${nodeModulesPkg}" (${clean})`;
  }

  if (!path.isAbsolute(clean) && !clean.startsWith(".")) {
    const barePkg = barePackageName(clean);

    if (barePkg !== undefined && FORBIDDEN_INLINED_PACKAGES.has(barePkg)) {
      return `server package "${barePkg}" (${clean})`;
    }
  }

  const relativeToSrc = path.relative(srcRoot, clean).replaceAll(path.sep, "/");

  if (
    relativeToSrc !== "" &&
    !relativeToSrc.startsWith("..") &&
    !path.isAbsolute(relativeToSrc) &&
    (isSliceEntry(relativeToSrc) ||
      FORBIDDEN_SRC_FILES.has(relativeToSrc) ||
      FORBIDDEN_SRC_PREFIXES.some((prefix) => relativeToSrc.startsWith(prefix)))
  ) {
    return `server runtime module "src/${relativeToSrc}"`;
  }

  return undefined;
};

export const findForbiddenInlinedModules = (
  moduleIds: readonly string[],
  rootDir = packageRoot
): readonly string[] => {
  const srcRoot = path.join(rootDir, "src");

  return moduleIds.flatMap((id) => {
    const reason = classifyForbiddenModule(id, srcRoot);

    return reason === undefined ? [] : [reason];
  });
};

export const validateClientBundleChunk = (
  fileName: string,
  expectedFileName: string,
  externalSpecifiers: readonly string[],
  moduleIds: readonly string[],
  allowedExternals: ReadonlySet<string>,
  rootDir = packageRoot
): readonly string[] => {
  const issues: string[] = [];

  if (fileName !== expectedFileName) {
    issues.push(
      `unexpected output chunk "${fileName}" (expected only "${expectedFileName}")`
    );
  }

  for (const specifier of externalSpecifiers) {
    if (specifier.startsWith("#")) {
      issues.push(
        `chunk "${fileName}" contains unresolved package-private import "${specifier}"`
      );
    } else if (!allowedExternals.has(specifier)) {
      issues.push(
        `chunk "${fileName}" imports unapproved external "${specifier}" (allowed: ${[...allowedExternals].toSorted().join(", ")})`
      );
    }
  }

  for (const forbidden of findForbiddenInlinedModules(moduleIds, rootDir)) {
    issues.push(`chunk "${fileName}" inlined forbidden ${forbidden}`);
  }

  return issues;
};

export const clientBundleGuard = (
  expectedFileName: string,
  allowedExternals: ReadonlySet<string>
): Plugin => ({
  generateBundle(_options, bundle) {
    const entries = Object.values(bundle);

    const chunks = entries.flatMap((output) =>
      output.type === "chunk" ? [output] : []
    );

    const issues: string[] = [];

    if (chunks.length === 0) {
      issues.push(`build emitted no chunks (expected "${expectedFileName}")`);
    }

    for (const output of entries) {
      if (output.type !== "chunk" && output.fileName !== expectedFileName) {
        issues.push(
          `unexpected output asset "${output.fileName}" (expected only "${expectedFileName}")`
        );
      }
    }

    for (const chunk of chunks) {
      const externals = [
        ...new Set([...chunk.imports, ...chunk.dynamicImports]),
      ];

      issues.push(
        ...validateClientBundleChunk(
          chunk.fileName,
          expectedFileName,
          externals,
          chunk.moduleIds,
          allowedExternals
        )
      );
    }

    if (issues.length > 0) {
      this.error(
        `Directorate client bundle contract failed for ${expectedFileName}:\n- ${issues.join("\n- ")}`
      );
    }
  },
  name: `directorate-client-bundle-guard-${expectedFileName}`,
});

const tuiExternal = (source: string) =>
  TUI_ALLOWED_EXTERNALS.has(source) ||
  source === "effect" ||
  source.startsWith("effect/") ||
  source === "@opencode/plugin" ||
  source.startsWith("@opencode/plugin/") ||
  isBuiltin(source);

export default defineConfig(({ mode }) => {
  if (mode === "tui") {
    return {
      build: {
        emptyOutDir: false,
        lib: {
          entry: "src/tui.ts",
          fileName: () => "tui.js",
          formats: ["es"],
        },
        outDir: "dist",
        rolldownOptions: {
          external: tuiExternal,
          output: {
            codeSplitting: false,
          },
        },
      },
      plugins: [clientBundleGuard("tui.js", TUI_ALLOWED_EXTERNALS)],
    };
  }

  return {
    plugins: [
      gui({ entry: "src/gui.ts" }),
      {
        config(config) {
          // OpenCode 2.4.2 requests a single GUI bundle using the Rollup option.
          const output = config.build?.rolldownOptions?.output;

          if (
            output &&
            !Array.isArray(output) &&
            Object.getOwnPropertyDescriptor(output, "inlineDynamicImports")
              ?.value === true
          ) {
            Reflect.deleteProperty(output, "inlineDynamicImports");
            output.codeSplitting = false;
          }
        },
        name: "opencode-gui-vite8",
      },
      clientBundleGuard("gui-experimental.cjs", GUI_ALLOWED_EXTERNALS),
    ],
  };
});
