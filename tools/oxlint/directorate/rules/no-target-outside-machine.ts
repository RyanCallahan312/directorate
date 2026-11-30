import { existsSync, realpathSync } from "node:fs";

import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { Predicate } from "effect";

import {
  matchingStateConfigSites,
  standaloneStateConfigSites,
} from "./state-config-symbol.ts";
import {
  bindingOf,
  carriesValue,
  enclosingFunction,
  memberName,
  nameOf,
  unwrap,
} from "./syntax.ts";

const transitionFields = new Set([
  "actions",
  "context",
  "guard",
  "input",
  "reenter",
]);

const isConst = (node: ESTree.VariableDeclarator) =>
  node.parent.type === "VariableDeclaration" && node.parent.kind === "const";

const importedXstatePath = (specifier: ESTree.Node) => {
  if (
    (specifier.type !== "ImportSpecifier" &&
      specifier.type !== "ImportNamespaceSpecifier") ||
    specifier.parent.type !== "ImportDeclaration" ||
    specifier.parent.importKind === "type"
  ) {
    return;
  }

  const module = specifier.parent.source.value;

  if (module !== "xstate" && module !== "@xstate/effect") {
    return;
  }

  if (specifier.type === "ImportNamespaceSpecifier") {
    return module;
  }

  if (specifier.importKind !== "type") {
    return `${module}/${nameOf(specifier.imported)}`;
  }
};

const xstatePath = (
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
    const base = xstatePath(source, node.object, seen);
    const member = memberName(node);

    return base && member ? `${base}/${member}` : undefined;
  }

  if (node.type === "CallExpression") {
    const factory = xstatePath(source, node.callee, seen);

    return factory === "xstate/setup" ||
      factory === "@xstate/effect/setupEffect"
      ? "setup"
      : undefined;
  }

  if (node.type === "Identifier") {
    for (const { node: def } of bindingOf(source, node)?.defs ?? []) {
      if (def.type === "VariableDeclarator" && isConst(def) && def.init) {
        return xstatePath(source, def.init, seen);
      }

      const path = importedXstatePath(def);

      if (path) {
        return path;
      }
    }
  }
};

type ConfigArgument = (call: ESTree.CallExpression) => ESTree.Node | undefined;

const configArgument = (
  source: SourceCode,
  stateConfig: (member: ESTree.MemberExpression) => boolean,
  call: ESTree.CallExpression
) => {
  const factory = xstatePath(source, call.callee);
  const [first, region] = call.arguments;

  if (factory === "xstate/createMachine" || factory === "setup/createMachine") {
    return first;
  }

  if (
    factory === "xstate/createStateConfig" ||
    factory === "setup/createStateConfig" ||
    (call.callee.type === "MemberExpression" &&
      memberName(call.callee) === "createStateConfig" &&
      stateConfig(call.callee))
  ) {
    return region ?? first;
  }
};

const inMachineLiteral = (configAt: ConfigArgument, node: ESTree.Node) => {
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.type === "CallExpression") {
      const config = configAt(ancestor);

      if (
        config &&
        unwrap(config).type === "ObjectExpression" &&
        config.range[0] <= node.range[0] &&
        config.range[1] >= node.range[1]
      ) {
        return true;
      }
    }
  }

  return false;
};

const transitionType = (type: ESTree.TSType | undefined) => {
  if (type?.type !== "TSTypeReference") {
    return false;
  }

  const { typeName } = type;

  const name = nameOf(
    typeName.type === "TSQualifiedName" ? typeName.right : typeName
  );

  return (
    name !== undefined && /Transition(?:Config|Definition|Result)$/u.test(name)
  );
};

const typedAsTransition = (object: ESTree.ObjectExpression) => {
  for (let node: ESTree.Node = object; node.parent; node = node.parent) {
    const { parent } = node;

    if (
      parent.type === "TSAsExpression" ||
      parent.type === "TSSatisfiesExpression"
    ) {
      if (transitionType(parent.typeAnnotation)) {
        return true;
      }
    } else if (
      parent.type === "VariableDeclarator" &&
      parent.id.type === "Identifier"
    ) {
      return transitionType(parent.id.typeAnnotation?.typeAnnotation);
    } else if (
      parent.type === "ReturnStatement" ||
      parent.type === "ArrowFunctionExpression"
    ) {
      return transitionType(
        enclosingFunction(node)?.returnType?.typeAnnotation
      );
    } else if (!carriesValue(parent, node)) {
      return false;
    }
  }

  return false;
};

const domainTarget = (value: ESTree.Node) => {
  const node = unwrap(value);

  return (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    memberName(node.callee) === "make" &&
    nameOf(node.callee.object) === "Target"
  );
};

const explicitRoute = (
  source: SourceCode,
  value: ESTree.Node,
  seen = new Set<ESTree.Node>()
): boolean => {
  const node = unwrap(value);

  if (seen.has(node)) {
    return false;
  }

  seen.add(node);

  if (node.type === "Identifier") {
    return (
      bindingOf(source, node)?.defs.some(
        ({ node: def }) =>
          def.type === "VariableDeclarator" &&
          isConst(def) &&
          def.init !== null &&
          explicitRoute(source, def.init, seen)
      ) ?? false
    );
  }

  return (
    node.type === "Literal" &&
    Predicate.isString(node.value) &&
    /^[#.]/u.test(node.value)
  );
};

const directRoutes = new Set([
  "always",
  "choice",
  "initial",
  "onDone",
  "onError",
  "onTimeout",
]);

type Slot = "route" | "callback" | "routes" | "state" | "states" | "invoke";

const containingSlots = (slot: Slot, field: string | undefined): Slot[] => {
  switch (slot) {
    case "route":
    case "callback": {
      const slots: Slot[] = ["routes"];

      if (directRoutes.has(field ?? "")) {
        slots.push("state");
      }

      if (["onDone", "onError", "onSnapshot"].includes(field ?? "")) {
        slots.push("invoke");
      }

      return slots;
    }

    case "routes": {
      return field === "on" || field === "after" ? ["state"] : [];
    }

    case "invoke": {
      return field === "invoke" ? ["state"] : [];
    }

    case "state": {
      return ["states"];
    }

    case "states": {
      return field === "states" ? ["state"] : [];
    }

    default: {
      return [];
    }
  }
};

const declaredValue = (node: ESTree.Node, parent: ESTree.Node) => {
  if (node.type === "FunctionDeclaration") {
    return node;
  }

  if (
    parent.type === "VariableDeclarator" &&
    parent.init === node &&
    parent.id.type === "Identifier" &&
    isConst(parent)
  ) {
    return parent;
  }
};

const returnedValue = (node: ESTree.Node, parent: ESTree.Node) =>
  (parent.type === "ReturnStatement" && parent.argument === node) ||
  (parent.type === "ArrowFunctionExpression" && parent.body === node);

// shortcut: follow same-file const reads and direct returns/calls; expand only when another routing form needs it.
const routePosition = (
  source: SourceCode,
  configAt: ConfigArgument,
  object: ESTree.ObjectExpression
) => {
  const seen = new Set<string>();

  const usedAs = (node: ESTree.Node, slot: Slot): boolean => {
    const key = `${node.range[0]}:${node.range[1]}:${slot}`;
    const { parent } = node;

    if (!parent || seen.has(key)) {
      return false;
    }

    seen.add(key);

    if (carriesValue(parent, node)) {
      return usedAs(parent, slot);
    }

    const declaration = declaredValue(node, parent);

    if (declaration) {
      return source
        .getDeclaredVariables(declaration)
        .some(({ references }) =>
          references.some((ref) => ref.isRead() && usedAs(ref.identifier, slot))
        );
    }

    if (parent.type === "CallExpression") {
      return (
        (slot === "state" && configAt(parent) === node) ||
        (slot === "callback" &&
          parent.callee === node &&
          usedAs(parent, "route"))
      );
    }

    if (slot === "route" && returnedValue(node, parent)) {
      const fn = enclosingFunction(node);

      return fn !== undefined && usedAs(fn, "callback");
    }

    if (slot === "invoke" && parent.type === "ArrayExpression") {
      return usedAs(parent, "invoke");
    }

    if (
      parent.type !== "Property" ||
      parent.value !== node ||
      parent.parent.type !== "ObjectExpression"
    ) {
      return false;
    }

    const field =
      !parent.computed || parent.key.type === "Literal"
        ? nameOf(parent.key)
        : undefined;

    return containingSlots(slot, field).some((next) =>
      usedAs(parent.parent, next)
    );
  };

  return usedAs(object, "route");
};

export const noTargetOutsideMachineRule = defineRule({
  createOnce(context) {
    let sites: Set<number> | undefined;

    const configAt: ConfigArgument = (call) =>
      configArgument(
        context.sourceCode,
        (member) => {
          if (!sites) {
            // The ratchet supplies sites from its existing TS7 snapshot.
            const shared = context.settings.directorateStateConfigSites;
            const { filename, sourceCode } = context;

            const positions =
              shared && Predicate.isObject(shared) && !Array.isArray(shared)
                ? matchingStateConfigSites(
                    existsSync(filename)
                      ? shared[realpathSync(filename)]
                      : undefined,
                    sourceCode.text
                  )
                : standaloneStateConfigSites(filename, sourceCode.text);

            sites = new Set(positions);
          }

          return sites.has(member.property.range[0]);
        },
        call
      );

    return {
      Property(node) {
        const { parent } = node;
        const source = context.sourceCode;

        if (
          parent.type !== "ObjectExpression" ||
          node.method ||
          node.kind !== "init" ||
          (node.computed && node.key.type !== "Literal") ||
          nameOf(node.key) !== "target" ||
          inMachineLiteral(configAt, node)
        ) {
          return;
        }

        const hasTransitionFields = parent.properties.some(
          (field) =>
            field.type === "Property" &&
            transitionFields.has(nameOf(field.key) ?? "")
        );

        if (
          typedAsTransition(parent) ||
          (!domainTarget(node.value) &&
            (hasTransitionFields ||
              explicitRoute(source, node.value) ||
              routePosition(source, configAt, parent)))
        ) {
          context.report({ messageId: "target", node: node.key });
        }
      },
      before() {
        sites = undefined;
      },
    };
  },
  meta: {
    messages: {
      target:
        "Return a domain decision and choose the transition target inside a createMachine or createStateConfig literal.",
    },
    type: "problem",
  },
});
