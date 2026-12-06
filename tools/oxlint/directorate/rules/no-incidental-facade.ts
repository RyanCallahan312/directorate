import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

import { isDeclaredSliceEntry } from "./module-boundaries.ts";
import { isSourcePath, sourcePathOf } from "./source-paths.ts";
import { importedReference, resolvedCallback, unwrap } from "./syntax.ts";

const subdomainFacades = new Set([
  "platform/claims.ts",
  "platform/git.ts",
  "platform/host.ts",
  "platform/mailroom.ts",
  "platform/station.ts",
  "records/lease.ts",
  "review/binding.ts",
]);

const forwardsParameter = (parameter: ESTree.Node, argument: ESTree.Node) => {
  if (parameter.type === "RestElement" && argument.type === "SpreadElement") {
    return forwardsParameter(parameter.argument, argument.argument);
  }

  return (
    parameter.type === "Identifier" &&
    argument.type === "Identifier" &&
    parameter.name === argument.name
  );
};

const delegatedExpression = (body: ESTree.Node) => {
  if (body.type !== "BlockStatement") {
    return body;
  }

  const [statement] = body.body;

  if (body.body.length !== 1) {
    return;
  }

  if (statement?.type === "ExpressionStatement") {
    return statement.expression;
  }

  if (statement?.type === "ReturnStatement") {
    return statement.argument;
  }
};

const isPassThrough = (source: SourceCode, node: ESTree.Node) => {
  const fn = resolvedCallback(source, node);

  if (!fn?.body || fn.async || fn.generator) {
    return false;
  }

  const expression = delegatedExpression(fn.body);
  const call = expression && unwrap(expression);

  if (
    !call ||
    call.type !== "CallExpression" ||
    call.optional ||
    call.arguments.length !== fn.params.length ||
    !fn.params.every((param, index) => {
      const argument = call.arguments[index];

      return argument !== undefined && forwardsParameter(param, argument);
    })
  ) {
    return false;
  }

  const target = resolvedCallback(source, call.callee);

  return (
    Boolean(importedReference(source, call.callee)) ||
    (target !== undefined && target !== fn)
  );
};

const isForwardingAlias = (source: SourceCode, node: ESTree.Node) =>
  Boolean(importedReference(source, node, true));

const isAliasDeclaration = (source: SourceCode, declaration: ESTree.Node) => {
  if (declaration.type === "TSTypeAliasDeclaration") {
    const type = declaration.typeAnnotation;

    return (
      !declaration.typeParameters &&
      type.type === "TSTypeReference" &&
      !type.typeArguments &&
      isForwardingAlias(source, type.typeName)
    );
  }

  return (
    declaration.type === "VariableDeclaration" &&
    declaration.kind === "const" &&
    declaration.declarations.every(
      ({ init }) => init && isForwardingAlias(source, init)
    )
  );
};

const forwardsNamedExport = (
  source: SourceCode,
  statement: ESTree.ExportNamedDeclaration
) =>
  statement.declaration
    ? isAliasDeclaration(source, statement.declaration)
    : Boolean(statement.source) ||
      statement.specifiers.every(({ local }) =>
        isForwardingAlias(source, local)
      );

export const noIncidentalFacadeRule = defineRule({
  create(context) {
    const file = sourcePathOf(context.cwd, context.filename);

    if (!isSourcePath(file)) {
      return {};
    }

    if (isDeclaredSliceEntry(file) || subdomainFacades.has(file)) {
      return {
        ExportAllDeclaration(node) {
          context.report({ messageId: "wildcard", node });
        },
      };
    }

    if (file === "rpc.ts") {
      return {};
    }

    const source = context.sourceCode;

    const checkWrapper = (node: ESTree.Node, exported: ESTree.Node = node) => {
      if (isPassThrough(source, node)) {
        context.report({ messageId: "wrapper", node: exported });
      }
    };

    return {
      ExportDefaultDeclaration(node) {
        checkWrapper(node.declaration);
      },
      ExportNamedDeclaration(node) {
        const { declaration } = node;

        if (declaration?.type === "VariableDeclaration") {
          for (const variable of declaration.declarations) {
            if (variable.init) {
              checkWrapper(variable.init, variable.id);
            }
          }
        } else if (declaration?.type === "FunctionDeclaration") {
          checkWrapper(declaration);
        } else if (!node.source) {
          for (const specifier of node.specifiers) {
            if (node.exportKind !== "type" && specifier.exportKind !== "type") {
              checkWrapper(specifier.local, specifier);
            }
          }
        }
      },
      Program(node) {
        let firstExport: ESTree.Node | undefined;

        for (const statement of node.body) {
          switch (statement.type) {
            case "ImportDeclaration": {
              if (statement.specifiers.length === 0) {
                return;
              }

              break;
            }

            case "VariableDeclaration":
            case "TSTypeAliasDeclaration": {
              if (!isAliasDeclaration(source, statement)) {
                return;
              }

              break;
            }

            case "ExportAllDeclaration": {
              firstExport ??= statement;

              break;
            }

            case "ExportDefaultDeclaration": {
              if (!isForwardingAlias(source, statement.declaration)) {
                return;
              }

              firstExport ??= statement;

              break;
            }

            case "ExportNamedDeclaration": {
              const { declaration, specifiers } = statement;

              if (
                !declaration &&
                !statement.source &&
                specifiers.length === 0
              ) {
                break;
              }

              if (!forwardsNamedExport(source, statement)) {
                return;
              }

              firstExport ??= statement;

              break;
            }

            default: {
              return;
            }
          }
        }

        if (firstExport) {
          context.report({ messageId: "facade", node: firstExport });
        }
      },
    };
  },
  meta: {
    messages: {
      facade:
        "Import from the owning module instead of adding a forwarding facade.",
      wildcard:
        "Use explicit named exports to define this facade's public surface.",
      wrapper:
        "Use the owning function directly instead of forwarding unchanged arguments.",
    },
    type: "problem",
  },
});
