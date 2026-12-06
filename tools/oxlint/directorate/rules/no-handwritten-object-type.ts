import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { Predicate } from "effect";

import { lexicalTypeParameterNames } from "../../anti-slop/shared/lexical-type-parameters.ts";
import type { NamedNode } from "./syntax.ts";
import { bindingOf, effectExportPath, nameOf, unwrap } from "./syntax.ts";

const isNode = (value: unknown): value is ESTree.Node =>
  Predicate.isObject(value) &&
  "type" in value &&
  Predicate.isString(value["type"]);

const children = function* children(source: SourceCode, node: ESTree.Node) {
  const keys = source.visitorKeys[node.type] ?? [];

  for (const [key, value] of Object.entries(node)) {
    if (!keys.includes(key)) {
      continue;
    }

    if (isNode(value)) {
      yield value;
    } else if (Array.isArray(value)) {
      yield* value.filter(isNode);
    }
  }
};

const isBoundTypeParameter = (source: SourceCode, name: NamedNode) =>
  lexicalTypeParameterNames(name, source.visitorKeys).has(name.name);

const isFunctionType = (
  source: SourceCode,
  type: ESTree.TSType,
  seen = new Set<ESTree.TSType>()
): boolean => {
  if (seen.has(type)) {
    return false;
  }

  seen.add(type);

  if (type.type === "TSParenthesizedType") {
    return isFunctionType(source, type.typeAnnotation, seen);
  }

  if (
    type.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" &&
    !isBoundTypeParameter(source, type.typeName)
  ) {
    return (
      bindingOf(source, type.typeName)?.defs.some(
        ({ node }) =>
          node.type === "TSTypeAliasDeclaration" &&
          isFunctionType(source, node.typeAnnotation, seen)
      ) ?? false
    );
  }

  return type.type === "TSFunctionType" || type.type === "TSConstructorType";
};

const isFunctionMember = (source: SourceCode, member: ESTree.TSSignature) =>
  member.type === "TSMethodSignature" ||
  member.type === "TSCallSignatureDeclaration" ||
  member.type === "TSConstructSignatureDeclaration" ||
  (member.type === "TSPropertySignature" &&
    member.typeAnnotation !== null &&
    isFunctionType(source, member.typeAnnotation.typeAnnotation));

const schemaClasses = new Set([
  "effect/Schema/Class",
  "effect/Schema/Error",
  "effect/Schema/TaggedClass",
  "effect/Schema/TaggedError",
]);

const hasNominalBrand = (node: ESTree.TSTypeLiteral) => {
  const [member] = node.members;

  const annotation =
    member?.type === "TSPropertySignature"
      ? member.typeAnnotation?.typeAnnotation
      : undefined;

  return (
    node.members.length === 1 &&
    member?.type === "TSPropertySignature" &&
    member.readonly &&
    !member.optional &&
    !member.computed &&
    nameOf(member.key) === "brand" &&
    annotation?.type === "TSTypeOperator" &&
    annotation.operator === "unique" &&
    annotation.typeAnnotation.type === "TSSymbolKeyword"
  );
};

const isSchemaClassBrand = (source: SourceCode, node: ESTree.TSTypeLiteral) => {
  const args = node.parent;

  if (
    !hasNominalBrand(node) ||
    args.type !== "TSTypeParameterInstantiation" ||
    args.params[1] !== node ||
    args.parent.type !== "CallExpression"
  ) {
    return false;
  }

  const call = args.parent;
  let base: ESTree.Node = call;

  while (
    base.parent?.type === "CallExpression" &&
    base.parent.callee === base
  ) {
    base = base.parent;
  }

  return (
    (base.parent?.type === "ClassDeclaration" ||
      base.parent?.type === "ClassExpression") &&
    base.parent.superClass === base &&
    schemaClasses.has(effectExportPath(source, call.callee) ?? "")
  );
};

const namesTypeParameter = (
  source: SourceCode,
  node: ESTree.Node,
  parameters: ReadonlySet<string>
): boolean => {
  if (node.type === "TSFunctionType" || node.type === "TSConstructorType") {
    return false;
  }

  if (
    node.type === "TSTypeReference" &&
    node.typeName.type === "Identifier" &&
    parameters.has(node.typeName.name)
  ) {
    return true;
  }

  for (const child of children(source, node)) {
    if (namesTypeParameter(source, child, parameters)) {
      return true;
    }
  }

  return false;
};

const bindsLocalType = (node: ESTree.Node) =>
  node.type === "TSInterfaceDeclaration" ||
  node.type === "TSTypeAliasDeclaration" ||
  node.type === "ClassDeclaration";

const stopsAtSignature = (node: ESTree.Node) =>
  node.type === "BlockStatement" ||
  node.type === "TSModuleBlock" ||
  node.type === "StaticBlock" ||
  node.type === "TSTypeQuery" ||
  ((node.type === "MethodDefinition" ||
    node.type === "PropertyDefinition" ||
    node.type === "AccessorProperty") &&
    (node.accessibility === "private" ||
      node.key.type === "PrivateIdentifier"));

const effectFunctionFactories = new Set([
  "effect/Effect/fn",
  "effect/Effect/fnUntraced",
]);

const constructsEffectFunction = (source: SourceCode, node: ESTree.Node) => {
  let callee = unwrap(node);

  while (callee.type === "CallExpression") {
    callee = unwrap(callee.callee);
  }

  return effectFunctionFactories.has(effectExportPath(source, callee) ?? "");
};

const signatureChildren = (source: SourceCode, node: ESTree.Node) => {
  if (node.type === "AssignmentPattern") {
    return [node.left];
  }

  if (node.type !== "CallExpression") {
    return children(source, node);
  }

  const callee = unwrap(node.callee);
  const signature: ESTree.Node[] = [];

  if (node.typeArguments) {
    signature.push(node.typeArguments);
  }

  if (callee.type === "CallExpression") {
    signature.push(callee);
  }

  const [definition] = node.arguments;

  if (definition && constructsEffectFunction(source, node)) {
    signature.push(definition);
  }

  return signature;
};

const exposedNodes = (source: SourceCode, program: ESTree.Program) => {
  const exposed = new Set<ESTree.Node>();

  const follow = (name: NamedNode, typesOnly: boolean) => {
    if (typesOnly && isBoundTypeParameter(source, name)) {
      return;
    }

    for (const { node } of bindingOf(source, name)?.defs ?? []) {
      if (!typesOnly || bindsLocalType(node)) {
        visit(node);
      }
    }
  };

  const visit = (node: ESTree.Node): void => {
    if (exposed.has(node)) {
      return;
    }

    exposed.add(node);

    if (stopsAtSignature(node)) {
      return;
    }

    if (
      node.type === "TSTypeReference" ||
      node.type === "TSInterfaceHeritage" ||
      node.type === "TSClassImplements"
    ) {
      const name =
        node.type === "TSTypeReference" ? node.typeName : node.expression;

      if (name.type === "Identifier") {
        follow(name, true);
      }
    }

    if (node.type === "VariableDeclarator") {
      visit(node.id);

      if (!node.init || node.id.typeAnnotation) {
        return;
      }

      const value = unwrap(node.init);

      if (value.type === "Identifier") {
        follow(value, false);
      }

      visit(node.init);

      return;
    }

    for (const child of signatureChildren(source, node)) {
      visit(child);
    }
  };

  for (const statement of program.body) {
    if (statement.type === "ExportNamedDeclaration" && !statement.source) {
      if (statement.declaration) {
        visit(statement.declaration);
      }

      for (const { local } of statement.specifiers) {
        if (local.type === "Identifier") {
          follow(local, false);
        }
      }
    } else if (statement.type === "ExportDefaultDeclaration") {
      const value = unwrap(statement.declaration);

      if (value.type === "Identifier") {
        follow(value, false);
      }

      visit(statement.declaration);
    }
  }

  return exposed;
};

export const noHandwrittenObjectTypeRule = defineRule({
  createOnce(context) {
    const objectTypes = new Map<
      ESTree.TSInterfaceDeclaration | ESTree.TSTypeLiteral,
      readonly ESTree.TSSignature[]
    >();

    return {
      "Program:exit"(program: ESTree.Program) {
        const source = context.sourceCode;
        const exposed = exposedNodes(source, program);

        for (const [node, members] of objectTypes) {
          if (
            node.type === "TSTypeLiteral" &&
            isSchemaClassBrand(source, node)
          ) {
            continue;
          }

          const data = members.filter(
            (member) => !isFunctionMember(source, member)
          );

          if (exposed.has(node)) {
            const isPort = members.length > 0 && data.length === 0;

            const parameters = lexicalTypeParameterNames(
              node,
              source.visitorKeys
            );

            const isGeneric =
              parameters.size > 0 &&
              data.length > 0 &&
              data.every(
                (member) =>
                  member.type === "TSPropertySignature" &&
                  member.typeAnnotation &&
                  namesTypeParameter(source, member.typeAnnotation, parameters)
              );

            if (!(isPort || isGeneric)) {
              context.report({
                messageId: "handwrittenObjectType",
                node: node.type === "TSInterfaceDeclaration" ? node.id : node,
              });
            }
          } else {
            for (const member of data) {
              if (!("readonly" in member && member.readonly)) {
                context.report({
                  messageId: "mutablePrivateMember",
                  node: member,
                });
              }
            }
          }
        }
      },
      TSInterfaceDeclaration(node) {
        objectTypes.set(node, node.body.body);
      },
      TSTypeLiteral(node) {
        objectTypes.set(node, node.members);
      },
      before() {
        objectTypes.clear();
      },
    };
  },
  meta: {
    docs: {
      description:
        "Derive exposed data shapes from their schemas or owners and keep private handwritten data shapes readonly.",
    },
    messages: {
      handwrittenObjectType:
        "This exposed object shape is written by hand. Give it an owner: a named `Schema.Struct` (or branded class) with a derived type, a type derived from what already owns it (`typeof X.Type`, `Parameters<typeof f>[0]`, `ReturnType<typeof make>`), or plain positional parameters.",
      mutablePrivateMember:
        "Give this private data member a `readonly` declaration or derive the shape from its owner.",
    },
    type: "problem",
  },
});
