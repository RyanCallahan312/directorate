import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

import {
  bindingOf,
  calleeName,
  carriesValue,
  enclosingFunction,
  memberName,
  nameOf,
} from "./syntax.ts";

const collections = new Set(["Map", "Set"]);

const synchronousCallbacks = new Set([
  "every",
  "filter",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "flatMap",
  "forEach",
  "groupBy",
  "map",
  "reduce",
  "reduceRight",
  "some",
  "sort",
  "toSorted",
]);

const retainedArguments = new Set(["add", "push", "set", "unshift"]);
const processInstallers = new Set(["defineProperty", "set"]);

const effectNamespace = /^(?:Effect|Stream|Layer)$/u;

const normalized = (name: string) =>
  name.replaceAll(/[^a-z0-9]/giu, "").toLowerCase();

const isOutside = (node: ESTree.Node, owner: ESTree.Node) =>
  node.range[0] < owner.range[0] || node.range[1] > owner.range[1];

const retainedBy = (
  source: SourceCode,
  receiver: ESTree.Node,
  owner: ESTree.Node
) => {
  if (receiver.type === "ThisExpression") {
    return true;
  }

  if (receiver.type === "MemberExpression") {
    return retainedBy(source, receiver.object, owner);
  }

  if (receiver.type !== "Identifier") {
    return false;
  }

  const binding = bindingOf(source, receiver);

  return (
    !binding?.defs.length ||
    binding.defs.some(({ node }) => isOutside(node, owner) || node === owner)
  );
};

const exportedDeclaration = (node: ESTree.Node) =>
  node.parent?.type === "ExportNamedDeclaration" ||
  node.parent?.type === "ExportDefaultDeclaration" ||
  node.parent?.parent?.type === "ExportNamedDeclaration";

const globalCollection = (source: SourceCode, callee: ESTree.Node) => {
  const root = callee.type === "MemberExpression" ? callee.object : callee;

  const kind =
    callee.type === "MemberExpression" ? memberName(callee) : nameOf(callee);

  if (
    kind &&
    collections.has(kind) &&
    root.type === "Identifier" &&
    (callee.type !== "MemberExpression" || root.name === "globalThis") &&
    !bindingOf(source, root)?.defs.length
  ) {
    return kind;
  }
};

const processKey = (source: SourceCode, key: ESTree.Node | undefined) => {
  if (key?.type !== "Identifier") {
    return;
  }

  for (const { node } of bindingOf(source, key)?.defs ?? []) {
    if (
      node.type === "VariableDeclarator" &&
      node.init?.type === "CallExpression" &&
      node.init.callee.type === "MemberExpression" &&
      nameOf(node.init.callee.object) === "Symbol" &&
      memberName(node.init.callee) === "for"
    ) {
      const [token] = node.init.arguments;

      if (token) {
        return nameOf(token)?.split("/").at(-1)?.split("@")[0];
      }
    }
  }
};

const valueContainer = (parent: ESTree.Node, node: ESTree.Node) => {
  switch (parent.type) {
    case "Property": {
      return parent.value === node && parent.parent.type === "ObjectExpression";
    }

    case "ObjectExpression": {
      return parent.properties.some((part) => part === node);
    }

    case "ArrayExpression": {
      return parent.elements.some((part) => part === node);
    }

    case "SpreadElement": {
      return parent.parent.type === "ObjectExpression";
    }

    default: {
      return carriesValue(parent, node);
    }
  }
};

// shortcut: intrafile escape analysis, extend with resolved calls if a new storage form is needed.
const tableEvidence = (
  source: SourceCode,
  allocation: ESTree.NewExpression
) => {
  const owner = enclosingFunction(allocation);
  const names = new Set<string>();
  const tracedData = new Set<ESTree.Node>();
  const tracedClosures = new Set<ESTree.Node>();
  let longLived = owner === undefined;

  const usesOf = (declaration: ESTree.Node) =>
    source
      .getDeclaredVariables(declaration)
      .flatMap((binding) =>
        binding.references
          .filter((ref) => ref.isRead())
          .map((ref) => ref.identifier)
      );

  const bareAllocation = (node: ESTree.Node) => {
    if (allocation.arguments.length !== 0) {
      return false;
    }

    if (node === allocation) {
      return true;
    }

    return (
      node.type === "Identifier" &&
      (bindingOf(source, node)?.defs.some(
        ({ node: declaration }) =>
          declaration.type === "VariableDeclarator" &&
          declaration.init === allocation &&
          usesOf(declaration).every((use) => use === node)
      ) ??
        false)
    );
  };

  const consumedHere = (node: ESTree.Node): boolean => {
    const { parent } = node;

    if (parent?.type === "CallExpression") {
      return (
        parent.callee === node ||
        synchronousCallbacks.has(memberName(parent.callee) ?? "")
      );
    }

    if (parent?.type === "VariableDeclarator" && parent.init === node) {
      const uses = usesOf(parent);

      return (
        uses.length > 0 &&
        uses.every(
          (use) => use.parent?.type === "CallExpression" && consumedHere(use)
        )
      );
    }

    return false;
  };

  const localReturnedCallback = (
    callback: ESTree.Node,
    factory: ESTree.Node
  ) => {
    if (
      callback.type !== "ArrowFunctionExpression" &&
      callback.type !== "FunctionExpression"
    ) {
      return false;
    }

    const declaration =
      factory.type === "FunctionDeclaration" ? factory : factory.parent;

    if (
      !declaration ||
      (declaration.type !== "FunctionDeclaration" &&
        declaration.type !== "VariableDeclarator") ||
      exportedDeclaration(declaration)
    ) {
      return false;
    }

    const uses = usesOf(declaration);

    return (
      uses.length > 0 &&
      uses.every(
        (use) =>
          use.parent?.type === "CallExpression" &&
          use.parent.callee === use &&
          consumedHere(use.parent)
      )
    );
  };

  const remember = (node: ESTree.Node) => {
    const name = nameOf(node);

    if (name) {
      names.add(name);
    }
  };

  const trace = {
    argument(parent: ESTree.CallExpression, closure: boolean) {
      const method = calleeName(parent.callee) ?? "";
      const [receiver, key] = parent.arguments;

      if (
        processInstallers.has(method) &&
        receiver &&
        nameOf(receiver) === "globalThis"
      ) {
        longLived = true;

        const slot = processKey(source, key);

        if (slot) {
          names.add(slot);
        }

        return;
      }

      if (
        owner &&
        parent.callee.type === "MemberExpression" &&
        retainedArguments.has(method) &&
        retainedBy(source, parent.callee.object, owner)
      ) {
        longLived = true;

        return;
      }

      if (method === "pipe") {
        trace.value(parent, closure);
      } else if (closure && !synchronousCallbacks.has(method)) {
        trace.callback(parent, method);
      }
    },
    binding(parent: ESTree.VariableDeclarator, closure: boolean) {
      const moduleBinding = !enclosingFunction(parent);

      longLived ||= moduleBinding;

      if (
        !closure &&
        (moduleBinding || !isOutside(parent, owner ?? allocation.parent))
      ) {
        remember(parent.id);
      }

      for (const use of usesOf(parent)) {
        if (!closure && owner) {
          trace.captures(use, owner);
        }

        trace.value(use, closure);
      }
    },
    callback(call: ESTree.CallExpression, method: string) {
      if (
        call.callee.type !== "MemberExpression" ||
        !effectNamespace.test(nameOf(call.callee.object) ?? "")
      ) {
        longLived = true;

        return;
      }

      longLived ||= method.startsWith("fork") || method === "addFinalizer";
      trace.value(call, true);
    },
    captures(use: ESTree.Node, boundary: ESTree.Node) {
      for (
        let inner = enclosingFunction(use);
        inner && inner !== boundary && !isOutside(inner, boundary);
        inner = enclosingFunction(inner)
      ) {
        trace.value(
          inner.type === "FunctionDeclaration" && inner.id ? inner.id : inner,
          true
        );
      }
    },
    container(node: ESTree.Node, parent: ESTree.Node, closure: boolean) {
      if (valueContainer(parent, node)) {
        if (
          parent.type === "Property" &&
          !closure &&
          (!owner || !isOutside(parent, owner))
        ) {
          remember(parent.key);
        }

        trace.value(parent, closure);
      } else if (
        parent.type === "MemberExpression" &&
        parent.object === node &&
        memberName(parent) === "pipe"
      ) {
        trace.pipe(parent, closure);
      } else if (
        parent.type === "AssignmentExpression" &&
        parent.right === node &&
        owner &&
        retainedBy(source, parent.left, owner)
      ) {
        longLived = true;

        if (
          !closure &&
          parent.left.type === "MemberExpression" &&
          parent.left.object.type === "ThisExpression"
        ) {
          remember(parent.left.property);
        }
      } else if (
        parent.type === "PropertyDefinition" &&
        parent.value === node
      ) {
        longLived = true;

        if (!closure) {
          remember(parent.key);
        }
      }
    },
    pipe(member: ESTree.MemberExpression, closure: boolean) {
      const call = member.parent;

      if (call.type === "CallExpression" && call.callee === member) {
        if (
          closure &&
          call.arguments.some((arg) =>
            (arg.type === "CallExpression"
              ? calleeName(arg.callee)
              : calleeName(arg)
            )?.startsWith("fork")
          )
        ) {
          longLived = true;
        }

        trace.value(call, closure);
      }
    },
    returning(node: ESTree.Node, closure: boolean) {
      const returnedFrom = enclosingFunction(node);

      if (!returnedFrom) {
        return;
      }

      if (closure && returnedFrom === owner) {
        longLived ||= !localReturnedCallback(node, returnedFrom);

        return;
      }

      const declaration =
        returnedFrom.type === "FunctionDeclaration"
          ? returnedFrom
          : returnedFrom.parent;

      if (
        !closure &&
        bareAllocation(node) &&
        (exportedDeclaration(declaration) || exportedDeclaration(returnedFrom))
      ) {
        longLived = true;
      }

      const uses =
        declaration.type === "FunctionDeclaration" ||
        declaration.type === "VariableDeclarator"
          ? usesOf(declaration)
          : [returnedFrom];

      if (
        !closure &&
        bareAllocation(node) &&
        uses.some((use) => use.parent?.type === "ExportSpecifier")
      ) {
        longLived = true;
      }

      for (const use of uses) {
        if (
          use.parent?.type === "CallExpression" &&
          use.parent.callee === use
        ) {
          trace.value(use.parent, closure);
        }
      }
    },
    value(node: ESTree.Node, closure: boolean): void {
      const seen = closure ? tracedClosures : tracedData;
      const { parent } = node;

      if (!parent || seen.has(node)) {
        return;
      }

      seen.add(node);

      if (parent.type === "VariableDeclarator" && parent.init === node) {
        trace.binding(parent, closure);
      } else if (parent.type === "FunctionDeclaration" && parent.id === node) {
        for (const use of usesOf(parent)) {
          trace.value(use, closure);
        }
      } else if (
        parent.type === "ReturnStatement" ||
        (parent.type === "ArrowFunctionExpression" && parent.body === node)
      ) {
        trace.returning(node, closure);
      } else if (parent.type === "CallExpression" && parent.callee !== node) {
        trace.argument(parent, closure);
      } else {
        trace.container(node, parent, closure);
      }
    },
  };

  trace.value(allocation, false);

  return { longLived, names };
};

export const noAnonymousTableRule = defineRule({
  createOnce(context) {
    return {
      NewExpression(node) {
        const kind = globalCollection(context.sourceCode, node.callee);

        if (kind === undefined) {
          return;
        }

        const { longLived, names } = tableEvidence(context.sourceCode, node);

        const file =
          context.filename
            .split(/[/\\]/u)
            .at(-1)
            ?.replace(/(?:-table)?\.[cm]?tsx?$/u, "") ?? "";

        if (
          longLived &&
          ![...names].some(
            (name) =>
              normalized(name) === normalized(file) &&
              !/^(?:data|entries|made|map|set|table)$/iu.test(name)
          )
        ) {
          context.report({
            data: { kind, name: [...names][0] ?? "unnamed" },
            messageId: "table",
            node,
          });
        }
      },
    };
  },
  meta: {
    messages: {
      table:
        "Move this long-lived {{kind}} ({{name}}) to a module named for the table.",
    },
    type: "problem",
  },
});
