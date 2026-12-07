import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

import {
  bindingOf,
  calleeName,
  carriesValue,
  enclosingFunction,
  isGlobalObject,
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

const tableWords = (name: string) =>
  name
    .replaceAll(/(?<lower>[a-z0-9])(?<upper>[A-Z])/gu, "$<lower> $<upper>")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(
      (word) => word && !/^(?:data|entries|made|map|set|table)$/u.test(word)
    );

const ownsTable = (name: string, file: readonly string[]) => {
  const words = tableWords(name);

  return (
    file.length > 0 &&
    words.length >= file.length &&
    words.some((_, start) =>
      file.every((word, index) => words[start + index] === word)
    )
  );
};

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
  const moduleOwners = new Set<string>();
  const tracedData = new Set<ESTree.Node>();
  const tracedClosures = new Set<ESTree.Node>();
  let longLived = owner === undefined;
  let processSlot = false;
  let anonymousExport = false;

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
    assignment(target: ESTree.Node, closure: boolean) {
      if (
        target.type === "MemberExpression" &&
        isGlobalObject(source, target.object)
      ) {
        processSlot = true;
        longLived = true;
      } else if (owner && retainedBy(source, target, owner)) {
        longLived = true;

        if (
          !closure &&
          target.type === "MemberExpression" &&
          target.object.type === "ThisExpression"
        ) {
          remember(target.property);
        }
      }
    },
    argument(parent: ESTree.CallExpression, closure: boolean) {
      const method = calleeName(parent.callee) ?? "";
      const [receiver] = parent.arguments;

      if (
        processInstallers.has(method) &&
        receiver &&
        isGlobalObject(source, receiver)
      ) {
        longLived = true;
        processSlot = true;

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

      if (!closure && moduleBinding && parent.id.type === "Identifier") {
        moduleOwners.add(parent.id.name);
      }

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
        parent.right === node
      ) {
        trace.assignment(parent.left, closure);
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

      const uses =
        declaration.type === "FunctionDeclaration" ||
        declaration.type === "VariableDeclarator"
          ? usesOf(declaration)
          : [returnedFrom];

      if (
        !closure &&
        returnedFrom === owner &&
        bareAllocation(node) &&
        (exportedDeclaration(declaration) ||
          exportedDeclaration(returnedFrom) ||
          uses.some((use) => use.parent?.type === "ExportSpecifier"))
      ) {
        longLived = true;
        anonymousExport = true;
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

  return { anonymousExport, longLived, moduleOwners, names, processSlot };
};

export const noAnonymousTableRule = defineRule({
  createOnce(context) {
    return {
      NewExpression(node) {
        const kind = globalCollection(context.sourceCode, node.callee);

        if (kind === undefined) {
          return;
        }

        const { anonymousExport, longLived, moduleOwners, names, processSlot } =
          tableEvidence(context.sourceCode, node);

        const basename = context.filename.split(/[/\\]/u).at(-1) ?? "";
        const file = tableWords(basename.replace(/\.[cm]?tsx?$/u, ""));
        const owners = moduleOwners.size > 0 ? moduleOwners : names;

        if (
          longLived &&
          (processSlot ||
            anonymousExport ||
            ![...owners].some((name) => ownsTable(name, file)))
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
        "Give this long-lived {{kind}} ({{name}}) an explicit owner in a module named for it. Do not retain it in a process slot or expose it through an anonymous collection factory.",
    },
    type: "problem",
  },
});
