import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

import { findPermanentAllowance, isRatcheted } from "./node-builtins-policy.ts";
import type { PermanentAllowance } from "./node-builtins-policy.ts";
import { normalizeSeparators } from "./source-paths.ts";
import { globalReference, nameOf, staticStringOf } from "./syntax.ts";

// Bun's `node:module` `isBuiltin` reports Bun-only and bundled modules alongside Node built-ins.
const NON_NODE_BUILTINS = new Set(["bun", "undici", "ws"]);

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

const repoPathOf = (cwd: string, filename: string) =>
  normalizeSeparators(
    path.relative(repoRoot, path.resolve(cwd, normalizeSeparators(filename)))
  );

export const canonicalNodeBuiltin = (specifier: string): string | undefined => {
  if (
    NON_NODE_BUILTINS.has(specifier) ||
    (specifier.includes(":") && !specifier.startsWith("node:"))
  ) {
    return;
  }

  if (!isBuiltin(specifier)) {
    return;
  }

  return specifier.startsWith("node:") ? specifier : `node:${specifier}`;
};

type BuiltinMessageId =
  | "childProcess"
  | "crypto"
  | "disallowedMember"
  | "fs"
  | "generic"
  | "os"
  | "path"
  | "url";

const messageIdFor = (canonicalModule: string): BuiltinMessageId => {
  const [base] = canonicalModule.split("/");

  switch (base) {
    case "node:fs": {
      return "fs";
    }

    case "node:path": {
      return "path";
    }

    case "node:os": {
      return "os";
    }

    case "node:child_process": {
      return "childProcess";
    }

    case "node:url": {
      return "url";
    }

    case "node:crypto": {
      return "crypto";
    }

    default: {
      return "generic";
    }
  }
};

const formatAllowedMembers = (allowance: PermanentAllowance) =>
  allowance.allowedMembers === "default"
    ? "default import"
    : allowance.allowedMembers.map((member) => `\`${member}\``).join(", ");

const isBuiltinLoaderCall = (
  source: SourceCode,
  node: ESTree.CallExpression
) => {
  const ref = globalReference(source, node.callee);

  if (!ref) {
    return false;
  }

  return (
    (ref.length === 1 && ref[0] === "require") ||
    (ref.length === 2 && ref[0] === "process" && ref[1] === "getBuiltinModule")
  );
};

export const noNodeBuiltinsRule = defineRule({
  create(context) {
    const { sourceCode: source } = context;
    const relativePath = repoPathOf(context.cwd, context.filename);

    const reportDisallowedReference = (
      node: ESTree.Node | null | undefined
    ) => {
      const specifier = staticStringOf(node);

      if (!node || specifier === undefined) {
        return;
      }

      const canonical = canonicalNodeBuiltin(specifier);

      if (canonical === undefined || isRatcheted(relativePath, canonical)) {
        return;
      }

      context.report({
        data: { specifier },
        messageId: messageIdFor(canonical),
        node,
      });
    };

    const reportDisallowedMember = (
      node: ESTree.Node,
      specifier: string,
      member: string,
      allowance: PermanentAllowance
    ) => {
      context.report({
        data: {
          allowed: formatAllowedMembers(allowance),
          member,
          specifier,
        },
        messageId: "disallowedMember",
        node,
      });
    };

    return {
      CallExpression(node) {
        if (!isBuiltinLoaderCall(source, node)) {
          return;
        }

        const [first] = node.arguments;

        if (first && first.type !== "SpreadElement") {
          reportDisallowedReference(first);
        }
      },
      ExportAllDeclaration(node) {
        reportDisallowedReference(node.source);
      },
      ExportNamedDeclaration(node) {
        reportDisallowedReference(node.source);
      },
      ImportDeclaration(node) {
        const specifier = staticStringOf(node.source);

        if (specifier === undefined) {
          return;
        }

        const canonical = canonicalNodeBuiltin(specifier);

        if (canonical === undefined || isRatcheted(relativePath, canonical)) {
          return;
        }

        const allowance = findPermanentAllowance(relativePath, canonical);

        if (!allowance) {
          context.report({
            data: { specifier },
            messageId: messageIdFor(canonical),
            node: node.source,
          });

          return;
        }

        if (node.specifiers.length === 0) {
          reportDisallowedMember(
            node.source,
            specifier,
            "side-effect import",
            allowance
          );

          return;
        }

        for (const spec of node.specifiers) {
          if (allowance.allowedMembers === "default") {
            if (spec.type === "ImportDefaultSpecifier") {
              continue;
            }

            const member =
              spec.type === "ImportNamespaceSpecifier"
                ? `* as ${spec.local.name}`
                : (nameOf(spec.imported) ?? spec.local.name);

            reportDisallowedMember(spec, specifier, member, allowance);
            continue;
          }

          if (spec.type === "ImportSpecifier") {
            const imported = nameOf(spec.imported);

            if (
              imported !== undefined &&
              allowance.allowedMembers.includes(imported)
            ) {
              continue;
            }

            reportDisallowedMember(
              spec,
              specifier,
              imported ?? spec.local.name,
              allowance
            );
            continue;
          }

          const member =
            spec.type === "ImportNamespaceSpecifier"
              ? `* as ${spec.local.name}`
              : "default";

          reportDisallowedMember(spec, specifier, member, allowance);
        }
      },
      ImportExpression(node) {
        reportDisallowedReference(node.source);
      },
      TSExternalModuleReference(node) {
        reportDisallowedReference(node.expression);
      },
      TSImportType(node) {
        reportDisallowedReference(node.source);
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow Node built-in module imports and dynamic lookups outside explicit permanent allowances and the shrinking ratchet baseline.",
    },
    messages: {
      childProcess:
        "Do not import Node built-in `{{specifier}}`. Use `ChildProcessSpawner` from `effect/process` or `Bun.spawn` / `Bun.spawnSync` instead.",
      crypto:
        "Do not import Node built-in `{{specifier}}`. Use Effect `SecureRandom`, `Bun.CryptoHasher`, or Web `crypto.randomUUID()` instead.",
      disallowedMember:
        "Node built-in `{{specifier}}` is only allowlisted here for {{allowed}}; remove disallowed import `{{member}}`.",
      fs: "Do not import Node built-in `{{specifier}}`. Use Effect `FileSystem.FileSystem`, `test/scratch.ts`, or `Bun.file` / `Bun.write` instead.",
      generic:
        "Do not import Node built-in `{{specifier}}`. Prefer Effect services, Bun/Web APIs, or an explicit allowlisted boundary.",
      os: "Do not import Node built-in `{{specifier}}`. Use `FileSystem.makeTempDirectoryScoped`, `test/scratch.ts`, or `ProcessIdentity` instead.",
      path: "Do not import Node built-in `{{specifier}}`. Use Effect `Path.Path` from `effect/Path` instead.",
      url: "Do not import Node built-in `{{specifier}}`. Use `import.meta.dirname`, `Bun.fileURLToPath`, `Bun.pathToFileURL`, or `Path.fromFileUrl` instead.",
    },
    type: "problem",
  },
});
