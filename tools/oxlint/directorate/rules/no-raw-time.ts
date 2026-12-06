import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { Predicate } from "effect";

import {
  bindingOf,
  memberName,
  nameOf,
  staticStringOf,
  unwrap,
} from "./syntax.ts";
import { rawTimeMessage, timeName } from "./time-name.ts";

const wrappers = new Set([
  "NullOr",
  "NullishOr",
  "UndefinedOr",
  "optional",
  "optionalKey",
]);

const schemaRefinements = new Set(["annotate", "annotateKey", "check"]);

const absentKeywords = new Set([
  "TSNullKeyword",
  "TSUndefinedKeyword",
  "TSVoidKeyword",
]);

const absentType = (type: ESTree.TSType) =>
  absentKeywords.has(type.type) ||
  (type.type === "TSLiteralType" &&
    type.literal.type === "Literal" &&
    type.literal.value === null);

const rawNumber = (
  source: SourceCode,
  type: ESTree.TSType,
  seen = new Set<ESTree.Node>()
): boolean => {
  if (seen.has(type)) {
    return false;
  }

  seen.add(type);

  switch (type.type) {
    case "TSNumberKeyword": {
      return true;
    }

    case "TSParenthesizedType": {
      return rawNumber(source, type.typeAnnotation, seen);
    }

    case "TSUnionType": {
      const present = type.types.filter((part) => !absentType(part));

      return (
        present.length > 0 &&
        present.every((part) => rawNumber(source, part, new Set(seen)))
      );
    }

    case "TSTypeReference": {
      if (type.typeName.type !== "Identifier" || type.typeArguments) {
        return false;
      }

      return (
        bindingOf(source, type.typeName)?.defs.some(
          ({ node }) =>
            node.type === "TSTypeAliasDeclaration" &&
            !node.typeParameters &&
            rawNumber(source, node.typeAnnotation, seen)
        ) ?? false
      );
    }

    default: {
      return false;
    }
  }
};

const immutableInitializer = (
  source: SourceCode,
  node: ESTree.Node & { readonly name: string }
) => {
  for (const { node: def } of bindingOf(source, node)?.defs ?? []) {
    if (
      def.type === "VariableDeclarator" &&
      def.parent.type === "VariableDeclaration" &&
      def.parent.kind === "const"
    ) {
      return def;
    }
  }
};

// shortcut: only resolve local type aliases and syntactically numeric defaults; use the compiler for contextual inference.
const numericDefault = (
  source: SourceCode,
  node: ESTree.Node,
  seen = new Set<ESTree.Node>()
): boolean => {
  if (seen.has(node)) {
    return false;
  }

  seen.add(node);

  switch (node.type) {
    case "Literal": {
      return Predicate.isNumber(node.value);
    }

    case "UnaryExpression": {
      return (
        (node.operator === "+" || node.operator === "-") &&
        numericDefault(source, node.argument, seen)
      );
    }

    case "TSAsExpression":
    case "TSTypeAssertion": {
      return rawNumber(source, node.typeAnnotation);
    }

    case "Identifier": {
      const binding = immutableInitializer(source, node);

      const annotation =
        binding?.id.type === "Identifier"
          ? binding.id.typeAnnotation
          : undefined;

      return annotation
        ? rawNumber(source, annotation.typeAnnotation)
        : Boolean(binding?.init && numericDefault(source, binding.init, seen));
    }

    default: {
      const value = unwrap(node);

      return value !== node && numericDefault(source, value, seen);
    }
  }
};

const importedPath = (
  source: SourceCode,
  node: ESTree.Node & { readonly name: string }
) => {
  for (const { node: specifier } of bindingOf(source, node)?.defs ?? []) {
    if (
      (specifier.type !== "ImportSpecifier" &&
        specifier.type !== "ImportNamespaceSpecifier") ||
      specifier.parent.type !== "ImportDeclaration" ||
      specifier.parent.importKind === "type"
    ) {
      continue;
    }

    const { value: moduleName } = specifier.parent.source;

    if (moduleName === "effect" || moduleName === "effect/Schema") {
      if (specifier.type === "ImportNamespaceSpecifier") {
        return moduleName;
      }

      if (specifier.importKind !== "type") {
        return `${moduleName}/${nameOf(specifier.imported)}`;
      }
    }
  }
};

const effectPath = (
  source: SourceCode,
  expression: ESTree.Node,
  seen = new Set<ESTree.Node>()
): string | undefined => {
  const node = unwrap(expression);

  if (seen.has(node)) {
    return;
  }

  seen.add(node);

  if (node.type === "MemberExpression") {
    const base = effectPath(source, node.object, seen);
    const member = memberName(node);

    return base && member ? `${base}/${member}` : undefined;
  }

  if (node.type === "Identifier") {
    const path = importedPath(source, node);

    if (path) {
      return path;
    }

    const init = immutableInitializer(source, node)?.init;

    if (init) {
      return effectPath(source, init, seen);
    }
  }
};

const schemaWrapper = (source: SourceCode, node: ESTree.Node) =>
  wrappers.has(
    effectPath(source, node)?.replace(/^effect\/Schema\//u, "") ?? ""
  );

const schemaReceiver = (source: SourceCode, call: ESTree.CallExpression) => {
  if (call.callee.type !== "MemberExpression") {
    return;
  }

  const method = memberName(call.callee) ?? "";

  if (
    schemaRefinements.has(method) ||
    (method === "pipe" &&
      call.arguments.every((argument) => schemaWrapper(source, argument)))
  ) {
    return call.callee.object;
  }
};

const finiteSchema = (
  source: SourceCode,
  value: ESTree.Node,
  seen = new Set<ESTree.Node>()
): boolean => {
  const node = unwrap(value);

  if (seen.has(node)) {
    return false;
  }

  seen.add(node);

  if (effectPath(source, node) === "effect/Schema/Finite") {
    return true;
  }

  if (node.type === "Identifier") {
    const init = immutableInitializer(source, node)?.init;

    return Boolean(init && finiteSchema(source, init, seen));
  }

  if (node.type !== "CallExpression") {
    return false;
  }

  const [argument] = node.arguments;

  const receiver = schemaReceiver(source, node);

  if (receiver && finiteSchema(source, receiver, seen)) {
    return true;
  }

  return (
    schemaWrapper(source, node.callee) &&
    argument !== undefined &&
    argument.type !== "SpreadElement" &&
    finiteSchema(source, argument, seen)
  );
};

const propertyType = (type: ESTree.TSType | undefined, name: string) => {
  if (type?.type !== "TSTypeLiteral") {
    return;
  }

  const explicit = type.members.find(
    (member): member is ESTree.TSPropertySignature =>
      member.type === "TSPropertySignature" && nameOf(member.key) === name
  );

  return explicit?.typeAnnotation?.typeAnnotation;
};

const isStoredType = (node: ESTree.Node) => {
  for (let { parent } = node; parent; { parent } = parent) {
    if (
      parent.type === "TSInterfaceDeclaration" ||
      parent.type === "TSTypeAliasDeclaration" ||
      parent.type === "ClassDeclaration"
    ) {
      return /^Stored[A-Z]/u.test(parent.id?.name ?? "");
    }
  }

  return false;
};

const isTimeBinding = (
  binding: ESTree.BindingIdentifier,
  type?: ESTree.TSType,
  key?: string
) => {
  const timeKey = timeName.test(key ?? "");

  // The property visitor reports an explicit annotation on the time key.
  if (timeKey && type && !binding.typeAnnotation) {
    return false;
  }

  return timeKey || timeName.test(binding.name);
};

export const noRawTimeRule = defineRule({
  createOnce(context) {
    const checkBinding = (
      input: ESTree.BindingPattern,
      type?: ESTree.TSType,
      key?: string
    ) => {
      const binding = input.type === "AssignmentPattern" ? input.left : input;
      const annotation = binding.typeAnnotation?.typeAnnotation ?? type;
      const source = context.sourceCode;

      if (binding.type === "ObjectPattern") {
        for (const field of binding.properties) {
          if (
            field.type !== "Property" ||
            (field.computed && field.key.type !== "Literal")
          ) {
            continue;
          }

          const name = nameOf(field.key) ?? "";

          checkBinding(field.value, propertyType(annotation, name), name);
        }
      }

      if (
        binding.type === "Identifier" &&
        isTimeBinding(binding, type, key) &&
        (annotation
          ? rawNumber(source, annotation)
          : input.type === "AssignmentPattern" &&
            numericDefault(source, input.right))
      ) {
        context.report({ messageId: "rawTime", node: binding });
      }
    };

    const checkParameters = (node: ESTree.Node) => {
      if (!("params" in node)) {
        return;
      }

      for (const param of node.params) {
        const input =
          param.type === "TSParameterProperty" ? param.parameter : param;

        if (
          input.type === "Identifier" ||
          input.type === "ObjectPattern" ||
          input.type === "AssignmentPattern"
        ) {
          checkBinding(input);
        }
      }
    };

    const checkProperty = (
      node: ESTree.PropertyDefinition | ESTree.TSPropertySignature
    ) => {
      const annotation = node.typeAnnotation?.typeAnnotation;
      const { key } = node;

      const directName =
        key.type === "PrivateIdentifier" ? key.name : nameOf(key);

      const name = node.computed ? staticStringOf(key) : directName;

      if (
        annotation &&
        timeName.test(name ?? "") &&
        rawNumber(context.sourceCode, annotation) &&
        !isStoredType(node)
      ) {
        context.report({ messageId: "rawTime", node: key });
      }
    };

    return {
      ArrowFunctionExpression: checkParameters,
      FunctionDeclaration: checkParameters,
      FunctionExpression: checkParameters,
      Property(node) {
        if (
          node.parent.type === "ObjectExpression" &&
          !node.method &&
          node.kind === "init" &&
          (!node.computed || node.key.type === "Literal") &&
          timeName.test(nameOf(node.key) ?? "") &&
          finiteSchema(context.sourceCode, node.value)
        ) {
          context.report({ messageId: "rawTime", node: node.key });
        }
      },
      PropertyDefinition: checkProperty,
      TSCallSignatureDeclaration: checkParameters,
      TSConstructSignatureDeclaration: checkParameters,
      TSConstructorType: checkParameters,
      TSDeclareFunction: checkParameters,
      TSEmptyBodyFunctionExpression: checkParameters,
      TSFunctionType: checkParameters,
      TSMethodSignature: checkParameters,
      TSPropertySignature: checkProperty,
      VariableDeclarator(node) {
        if (
          node.parent.type === "VariableDeclaration" &&
          node.parent.kind === "const" &&
          node.id.type === "Identifier" &&
          node.id.name.endsWith("_MS")
        ) {
          context.report({ messageId: "constant", node: node.id });
        }
      },
    };
  },
  meta: {
    messages: {
      constant:
        "Name the time value and use Duration instead of a _MS constant.",
      rawTime: rawTimeMessage,
    },
    type: "problem",
  },
});
