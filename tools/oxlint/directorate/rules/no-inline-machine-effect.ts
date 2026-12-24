import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { Predicate } from "effect";

import {
  bindingOf,
  effectMember,
  globalReference,
  importedReference,
  isCallback,
  referencePath,
  resolvedCallback,
  resolvedValue,
  returnedExpressions,
  unwrap,
} from "./syntax.ts";

const ENQUEUE_NAMES = new Set(["enq", "enqueue"]);

const EFFECT_LOGIC = new Set([
  "createEffectEventStreamLogic",
  "createEffectLogic",
  "createEffectStreamLogic",
]);

const CONFIG_METHODS = new Set(["createMachine", "createStateConfig"]);

const EFFECT_VALUES = new Set([
  "interrupt",
  "never",
  "scope",
  "void",
  "yieldNow",
]);

const xstateExport = (
  source: SourceCode,
  expression: ESTree.Node
): string | undefined => {
  const ref = importedReference(source, expression);

  if (ref?.module === "@xstate/effect" && ref.path.length === 1) {
    return ref.path[0];
  }

  return undefined;
};

const isSetup = (
  source: SourceCode,
  call: ESTree.CallExpression,
  seen = new Set<ESTree.Node>()
): boolean => {
  if (seen.has(call)) {
    return false;
  }

  seen.add(call);

  if (xstateExport(source, call.callee) === "setupEffect") {
    return true;
  }

  const ref = referencePath(source, call.callee);

  return (
    ref?.root.type === "CallExpression" &&
    ref.path.length === 1 &&
    ref.path[0] === "extend" &&
    isSetup(source, ref.root, seen)
  );
};

const isConfiguration = (source: SourceCode, call: ESTree.CallExpression) => {
  if (isSetup(source, call)) {
    return true;
  }

  const ref = referencePath(source, call.callee);
  const method = ref?.path[0];

  return (
    ref?.root.type === "CallExpression" &&
    ref.path.length === 1 &&
    method !== undefined &&
    CONFIG_METHODS.has(method) &&
    isSetup(source, ref.root)
  );
};

const isPromiseResolve = (callee: ESTree.Node) =>
  callee.type === "MemberExpression" &&
  callee.object.type === "Identifier" &&
  callee.object.name === "Promise" &&
  callee.property.type === "Identifier" &&
  callee.property.name === "resolve";

// Match the installed xstate-effect rule's syntax checks so it owns the original cases.
const upstreamEffect = (node: ESTree.Node): boolean => {
  if (node.type !== "CallExpression") {
    return false;
  }

  const [first] = node.arguments;

  if (isPromiseResolve(node.callee)) {
    return first !== undefined && upstreamEffect(first);
  }

  let root: ESTree.Node = node.callee;

  while (root.type === "MemberExpression" || root.type === "CallExpression") {
    root = root.type === "MemberExpression" ? root.object : root.callee;
  }

  return root.type === "Identifier" && root.name === "Effect";
};

const resolvesToEffect = (
  source: SourceCode,
  node: ESTree.Node,
  seen = new Set<ESTree.Node>()
): boolean => {
  const member = effectMember(source, node);

  if (member !== undefined && member !== "" && EFFECT_VALUES.has(member)) {
    return true;
  }

  const value = resolvedValue(source, node);

  if (value?.type !== "CallExpression" || seen.has(value)) {
    return false;
  }

  seen.add(value);

  const [first] = value.arguments;
  const callee = unwrap(value.callee);
  const global = globalReference(source, callee);

  if (
    global?.length === 2 &&
    global[0] === "Promise" &&
    global[1] === "resolve"
  ) {
    return first !== undefined && resolvesToEffect(source, first, seen);
  }

  return (
    effectMember(source, callee) !== undefined ||
    (callee.type === "CallExpression" &&
      resolvesToEffect(source, callee, seen)) ||
    (callee.type === "MemberExpression" &&
      resolvesToEffect(source, callee.object, seen))
  );
};

const coveredSpawn = (callee: ESTree.Node, logic: ESTree.Node) =>
  callee.type === "MemberExpression" &&
  callee.object.type === "Identifier" &&
  ENQUEUE_NAMES.has(callee.object.name) &&
  callee.property.type === "Identifier" &&
  callee.property.name === "spawn" &&
  logic.type === "CallExpression" &&
  logic.callee.type === "Identifier" &&
  EFFECT_LOGIC.has(logic.callee.name);

export const noInlineMachineEffectRule = defineRule({
  create(context) {
    const { sourceCode: source } = context;
    const enqueueParameters = new Set<ESTree.Node>();
    const seenConfigurations = new Set<ESTree.Node>();
    const calls: ESTree.CallExpression[] = [];

    const checkSpawn = (callee: ESTree.Node, first: ESTree.Node) => {
      const logic = unwrap(first);

      const constructor =
        logic.type === "CallExpression" && xstateExport(source, logic.callee);

      if (
        Predicate.isString(constructor) &&
        constructor !== "" &&
        EFFECT_LOGIC.has(constructor) &&
        !coveredSpawn(callee, first)
      ) {
        context.report({ messageId: "inlineSpawn", node: logic });
      }
    };

    const checkAction = (callee: ESTree.Node, first: ESTree.Node) => {
      // Passing a registered action by reference is allowed; only inline callbacks are discarded.
      const callback = unwrap(first);

      if (!isCallback(callback) || !callback.body) {
        return;
      }

      for (const returned of returnedExpressions(source, callback.body)) {
        const upstream =
          callee.type === "Identifier" &&
          ENQUEUE_NAMES.has(callee.name) &&
          isCallback(first) &&
          upstreamEffect(returned);

        if (!upstream && resolvesToEffect(source, returned)) {
          context.report({ messageId: "inlineAction", node: returned });
        }
      }
    };

    const findEnqueueParameters = (node: ESTree.Node) => {
      const value = resolvedValue(source, node);

      if (!value || seenConfigurations.has(value)) {
        return;
      }

      seenConfigurations.add(value);

      const callback = resolvedCallback(source, value);
      const enqueue = callback?.params[1];

      if (enqueue?.type === "Identifier") {
        enqueueParameters.add(enqueue);
      }

      if (value.type === "ObjectExpression") {
        for (const property of value.properties) {
          findEnqueueParameters(
            property.type === "Property" ? property.value : property.argument
          );
        }
      } else if (value.type === "ArrayExpression") {
        for (const item of value.elements) {
          if (item) {
            findEnqueueParameters(
              item.type === "SpreadElement" ? item.argument : item
            );
          }
        }
      }
    };

    return {
      CallExpression(node) {
        const [first] = node.arguments;

        if (!first) {
          return;
        }

        if (isConfiguration(source, node)) {
          findEnqueueParameters(first);
        }

        calls.push(node);
      },
      "Program:exit"() {
        for (const {
          arguments: [first],
          callee,
        } of calls) {
          const ref = referencePath(source, callee);

          if (
            !first ||
            ref?.root.type !== "Identifier" ||
            !(
              bindingOf(source, ref.root)?.defs.some((def) =>
                enqueueParameters.has(def.name)
              ) === true
            )
          ) {
            continue;
          }

          if (ref.path.length === 1 && ref.path[0] === "spawn") {
            checkSpawn(callee, first);
          } else if (ref.path.length === 0) {
            checkAction(callee, first);
          }
        }
      },
    };
  },
  meta: {
    messages: {
      inlineAction:
        "This inline action's Effect is discarded. Register it in setupEffect({ actions }) and enqueue the registered action.",
      inlineSpawn:
        "Register this Effect logic in setupEffect({ actors }) and spawn the registered actor.",
    },
    type: "problem",
  },
});
