import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

import {
  effectMember,
  globalReference,
  importedReference,
  propertyName,
  referencePath,
  resolvedCallback,
  resolvedValue,
} from "./syntax.ts";

const EFFECT_CALLBACKS = new Set([
  "acquireRelease",
  "acquireUseRelease",
  "andThen",
  "callback",
  "catch",
  "catchCause",
  "catchIf",
  "catchTag",
  "catchTags",
  "ensuring",
  "filter",
  "filterOrElse",
  "filterOrFail",
  "findFirst",
  "flatMap",
  "fn",
  "fnUntraced",
  "fnUntracedEager",
  "forEach",
  "gen",
  "interruptibleMask",
  "map",
  "mapError",
  "match",
  "matchEffect",
  "onExit",
  "onInterrupt",
  "onError",
  "onExitIf",
  "partition",
  "promise",
  "reduce",
  "scopedWith",
  "suspend",
  "sync",
  "tap",
  "tapError",
  "tapErrorTag",
  "timeoutOrElse",
  "try",
  "tryPromise",
  "uninterruptibleMask",
  "use",
  "whileLoop",
  "zipWith",
]);

const OPTIONS_CALLBACKS = new Set([
  "catchTags",
  "match",
  "matchEffect",
  "timeoutOrElse",
  "try",
  "tryPromise",
  "whileLoop",
]);

const callbackOwner = (source: SourceCode, callee: ESTree.Node) => {
  const reference = referencePath(source, callee);

  if (
    reference?.path.length === 0 &&
    reference.root.type === "CallExpression" &&
    effectMember(source, reference.root.callee) === "fn"
  ) {
    return "fn";
  }

  return effectMember(source, callee);
};

const replacementFor = (source: SourceCode, callee: ESTree.Node) => {
  const ref = importedReference(source, callee);

  if (ref?.module === "crypto" || ref?.module === "node:crypto") {
    return ref.path.length === 1 && ref.path[0] === "randomUUID"
      ? "secureRandom"
      : undefined;
  }

  if (ref?.module === "path" || ref?.module === "node:path") {
    // The POSIX and Windows variants also delegate to a Path implementation.
    return ref.path.length > 0 ? "pathService" : undefined;
  }

  const global = globalReference(source, callee);

  if (
    global?.length === 2 &&
    global[0] === "crypto" &&
    global[1] === "randomUUID"
  ) {
    return "secureRandom";
  }
};

export const preferEffectPlatformServiceRule = defineRule({
  create(context) {
    const { sourceCode: source } = context;
    const callbacks = new Set<ESTree.Node>();

    const calls = new Map<
      ESTree.CallExpression,
      "secureRandom" | "pathService"
    >();

    const addCallback = (expression: ESTree.Node) => {
      const callback = resolvedCallback(source, expression);

      if (callback) {
        callbacks.add(callback);
      }
    };

    return {
      CallExpression(node) {
        const replacement = replacementFor(source, node.callee);

        if (replacement) {
          calls.set(node, replacement);
        }

        const member = callbackOwner(source, node.callee);

        if (!member || !EFFECT_CALLBACKS.has(member)) {
          return;
        }

        for (const argument of node.arguments) {
          addCallback(argument);

          const options = resolvedValue(source, argument);

          if (
            options?.type === "ObjectExpression" &&
            OPTIONS_CALLBACKS.has(member)
          ) {
            for (const property of options.properties) {
              if (
                property.type === "Property" &&
                propertyName(property) !== undefined
              ) {
                addCallback(property.value);
              }
            }
          }
        }
      },
      "Program:exit"() {
        for (const [node, messageId] of calls) {
          for (
            let parent: ESTree.Node | null = node.parent;
            parent;
            { parent } = parent
          ) {
            if (callbacks.has(parent)) {
              context.report({ messageId, node });
              break;
            }
          }
        }
      },
    };
  },
  meta: {
    messages: {
      pathService:
        "Use Path.Path from effect/Path for path operations inside Effect callbacks.",
      secureRandom:
        "Use SecureRandom from effect/crypto for UUID generation inside Effect callbacks.",
    },
    type: "suggestion",
  },
});
