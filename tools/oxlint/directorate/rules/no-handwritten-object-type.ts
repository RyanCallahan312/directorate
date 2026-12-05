import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

/** The nominal brand every Schema class passes as its second type argument. */
const BRAND = /^\{\s*readonly brand: unique symbol;?\s*\}$/u;

/** Type parameters declared by the node's enclosing functions, type aliases, interfaces, and classes. */
const typeParametersInScope = (node: ESTree.Node | null): readonly string[] => {
  if (node === null) {
    return [];
  }

  const own =
    "typeParameters" in node &&
    node.typeParameters?.type === "TSTypeParameterDeclaration"
      ? node.typeParameters.params.map((parameter) => parameter.name.name)
      : [];

  return [...own, ...typeParametersInScope(node.parent)];
};

const isFunctionMember = (member: ESTree.TSSignature) =>
  member.type === "TSMethodSignature" ||
  member.type === "TSCallSignatureDeclaration" ||
  (member.type === "TSPropertySignature" &&
    member.typeAnnotation?.typeAnnotation.type === "TSFunctionType");

const declarationName = (node: ESTree.Node): string | undefined => {
  if (
    (node.type === "TSInterfaceDeclaration" ||
      node.type === "TSTypeAliasDeclaration" ||
      node.type === "FunctionDeclaration" ||
      node.type === "ClassDeclaration") &&
    node.id !== null
  ) {
    return node.id.name;
  }

  if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
    return node.id.name;
  }

  return undefined;
};

const isExported = (
  node: ESTree.Node | null,
  reexported: ReadonlySet<string>
): boolean => {
  let current = node;

  while (current !== null) {
    if (
      current.type === "ExportNamedDeclaration" ||
      current.type === "ExportDefaultDeclaration"
    ) {
      return true;
    }

    const name = declarationName(current);

    if (
      name !== undefined &&
      reexported.has(name) &&
      (current.parent?.type === "Program" ||
        (current.type === "VariableDeclarator" &&
          current.parent?.parent?.type === "Program"))
    ) {
      return true;
    }

    current = current.parent;
  }

  return false;
};

/**
 * Ban hand-written object shapes on exported declarations: exported interfaces and object type literals.
 * Domain models, stored codecs, tool/RPC inputs, errors, and exported API shapes belong to a schema or derived type.
 * Unexported intra-module helpers may use plain readonly object types.
 * Three exported shapes remain exempt: the class brand, a generic slot naming an in-scope type parameter,
 * and a pure function bag (a port).
 */
export const noHandwrittenObjectTypeRule = defineRule({
  createOnce(context) {
    let reexported = new Set<string>();

    const allowed = (
      node: ESTree.Node,
      members: readonly ESTree.TSSignature[]
    ) => {
      if (!isExported(node, reexported)) {
        return true;
      }

      const source = context.sourceCode.getText(node);

      return (
        BRAND.test(source) ||
        (members.length > 0 && members.every(isFunctionMember)) ||
        typeParametersInScope(node).some((name) =>
          new RegExp(`\\b${name}\\b`, "u").test(source)
        )
      );
    };

    return {
      Program(program) {
        reexported = new Set<string>();

        for (const statement of program.body) {
          if (
            statement.type === "ExportNamedDeclaration" &&
            statement.source === null
          ) {
            for (const specifier of statement.specifiers) {
              if (specifier.local.type === "Identifier") {
                reexported.add(specifier.local.name);
              }
            }
          }
        }
      },
      TSInterfaceDeclaration(node) {
        if (!allowed(node, node.body.body)) {
          context.report({ messageId: "handwrittenObjectType", node: node.id });
        }
      },
      TSTypeLiteral(node) {
        if (!allowed(node, node.members)) {
          context.report({ messageId: "handwrittenObjectType", node });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow hand-written object types on exported declarations; derive exported data shapes from schemas or values that own them.",
    },
    messages: {
      handwrittenObjectType:
        "This exported object shape is written by hand. Give it an owner: a named `Schema.Struct` (or branded class) with a derived type, a type derived from what already owns it (`typeof X.Type`, `Parameters<typeof f>[0]`, `ReturnType<typeof make>`), or plain positional parameters. Unexported intra-module helpers may use readonly object types.",
    },
    type: "problem",
  },
});
