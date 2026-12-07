import type { ESTree, SourceCode, Variable } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

import {
  bindingOf,
  enclosingFunction,
  globalReference,
  memberName,
  referencePath,
  resolvedCallback,
} from "./syntax.ts";

const referencedBinding = (source: SourceCode, expression: ESTree.Node) => {
  const ref = referencePath(source, expression);

  if (ref?.path.length === 0 && ref.root.type === "Identifier") {
    return bindingOf(source, ref.root);
  }
};

const registryOf = (source: SourceCode, expression: ESTree.Node) => {
  const ref = referencePath(source, expression);

  if (
    ref?.path.length !== 0 ||
    ref.root.type !== "NewExpression" ||
    ref.root.parent.type !== "VariableDeclarator" ||
    ref.root.parent.init !== ref.root ||
    ref.root.parent.id.type !== "Identifier"
  ) {
    return;
  }

  const name = globalReference(source, ref.root.callee);

  if (name?.length === 1 && name[0] === "Set") {
    return ref.root;
  }
};

interface Subscription {
  readonly fn: ESTree.Node;
  readonly parameter: Variable;
  readonly registry: ESTree.NewExpression;
}

interface Iteration {
  readonly body: ESTree.Node;
  readonly parameter: Variable;
  readonly registry: ESTree.NewExpression;
}

const iteratedSet = (expression: ESTree.Expression) => {
  if (
    expression.type === "CallExpression" &&
    expression.callee.type === "MemberExpression"
  ) {
    const method = memberName(expression.callee);

    if (method === "values" || method === "keys") {
      return expression.callee.object;
    }
  }

  return expression;
};

export const noManualSignalRegistryRule = defineRule({
  create(context) {
    const { sourceCode: source } = context;
    const adds: Subscription[] = [];
    const deletes: Subscription[] = [];
    const returnedClosures = new Map<ESTree.Node, Set<ESTree.Node>>();
    const invoked = new Map<Variable, ESTree.CallExpression[]>();

    const iterations: Iteration[] = [];

    const recordIteration = (
      set: ESTree.Node,
      element: ESTree.Node | undefined,
      body: ESTree.Node | null
    ) => {
      const registry = registryOf(source, set);

      const parameter =
        element?.type === "Identifier" && bindingOf(source, element);

      if (registry && parameter && body) {
        iterations.push({ body, parameter, registry });
      }
    };

    return {
      CallExpression(node) {
        const {
          arguments: [first],
          callee,
        } = node;

        const binding = referencedBinding(source, callee);

        if (binding) {
          const calls = invoked.get(binding) ?? [];
          calls.push(node);
          invoked.set(binding, calls);
        }

        if (!first || callee.type !== "MemberExpression") {
          return;
        }

        const method = memberName(callee);

        if (method === "forEach") {
          const callback = resolvedCallback(source, first);

          if (callback) {
            recordIteration(callee.object, callback.params[0], callback.body);
          }
        }

        if (method === "add" || method === "delete") {
          const registry = registryOf(source, callee.object);
          const parameter = referencedBinding(source, first);
          const fn = enclosingFunction(node);

          if (
            registry &&
            parameter?.defs.some((def) => def.type === "Parameter") &&
            fn
          ) {
            const operations = method === "add" ? adds : deletes;
            operations.push({ fn, parameter, registry });
          }
        }
      },
      ForOfStatement(node) {
        if (node.left.type === "VariableDeclaration") {
          recordIteration(
            iteratedSet(node.right),
            node.left.declarations[0]?.id,
            node.body
          );
        }
      },
      ReturnStatement(node) {
        const fn = enclosingFunction(node);

        const closure =
          node.argument && resolvedCallback(source, node.argument);

        if (fn && closure) {
          const owners =
            returnedClosures.get(closure) ?? new Set<ESTree.Node>();

          owners.add(fn);
          returnedClosures.set(closure, owners);
        }
      },
      "Program:exit"() {
        const signalled = new Set<ESTree.NewExpression>();

        for (const { body, parameter, registry } of iterations) {
          if (
            invoked
              .get(parameter)
              ?.some(
                (call) =>
                  call.range[0] >= body.range[0] &&
                  call.range[1] <= body.range[1]
              )
          ) {
            signalled.add(registry);
          }
        }

        for (const added of adds) {
          if (
            signalled.has(added.registry) &&
            deletes.some(
              (removed) =>
                removed.registry === added.registry &&
                removed.parameter === added.parameter &&
                returnedClosures.get(removed.fn)?.has(added.fn)
            )
          ) {
            context.report({ messageId: "registry", node: added.registry });
            signalled.delete(added.registry);
          }
        }
      },
    };
  },
  meta: {
    messages: {
      registry:
        "Use Effect PubSub or an Effect-managed stream for subscriber registration and notification.",
    },
    type: "problem",
  },
});
