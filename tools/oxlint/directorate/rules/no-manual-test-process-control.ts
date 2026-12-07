import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { Predicate } from "effect";

import {
  calleeName,
  globalReference,
  importedReference,
  propertyName,
  resolvedValue,
  staticStringOf,
} from "./syntax.ts";

const launchers = new Set([
  "exec",
  "execFile",
  "execFileSync",
  "execSync",
  "inheritSync",
  "probeSync",
  "runAsync",
  "runSync",
  "spawn",
  "spawnOwned",
  "spawnSync",
]);

const shell = /(?:^|[/\\])(?:ba|da|z|k)?sh$/u;

const killByName =
  /(?:^|[;&|\n(])\s*["']?(?:[\w./-]*\/)?(?:pkill|killall)["']?(?=\s|$)/u;

const killGroup =
  /(?:^|[;&|\n(])\s*(?:[\w./-]*\/)?kill\s+(?:-(?:[1-9]\d*|[A-Z]+)\s+)?(?:--\s+)?["']?(?:-(?=[\d$]|$)|0(?=["'\s;&|)]|$))/u;

export const unsafeProcessCommand = (command: string) =>
  killByName.test(command) || killGroup.test(command);

const resolvesToProcessKill = (source: SourceCode, callee: ESTree.Node) => {
  const global = globalReference(source, callee);

  if (global?.length === 2 && global[0] === "process" && global[1] === "kill") {
    return true;
  }

  const imported = importedReference(source, callee);

  return (
    (imported?.module === "node:process" || imported?.module === "process") &&
    imported.path.length === 1 &&
    imported.path[0] === "kill"
  );
};

const resolvesToLauncher = (source: SourceCode, callee: ESTree.Node) => {
  if (launchers.has(calleeName(callee) ?? "")) {
    return true;
  }

  const launcher = importedReference(source, callee);

  if (
    launcher?.module === "node:child_process" ||
    launcher?.module === "child_process" ||
    launcher?.module === "bun"
  ) {
    return launchers.has(launcher.path[0] ?? "");
  }

  const global = globalReference(source, callee);

  return global?.[0] === "Bun" && launchers.has(global[1] ?? "");
};

const staticCommand = (node: ESTree.Node | undefined): string | undefined => {
  if (node?.type === "TemplateLiteral") {
    return node.quasis.map((quasi) => quasi.value.cooked ?? "").join("$");
  }

  if (node?.type === "BinaryExpression" && node.operator === "+") {
    const left = staticCommand(node.left);

    return left === undefined
      ? undefined
      : left + (staticCommand(node.right) ?? "$");
  }

  return staticStringOf(node);
};

const at = (
  source: SourceCode,
  args: readonly (ESTree.Node | null)[] | undefined,
  index: number
) => {
  const arg = args?.[index];

  return arg ? resolvedValue(source, arg) : undefined;
};

const hasUnsafeCommand = (
  source: SourceCode,
  args: ESTree.CallExpression["arguments"]
) => {
  let first = at(source, args, 0);

  if (first?.type === "ObjectExpression") {
    const cmd = first.properties.find(
      (property) =>
        property.type === "Property" && propertyName(property) === "cmd"
    );

    first =
      cmd?.type === "Property" ? resolvedValue(source, cmd.value) : undefined;
  }

  const argv = first?.type === "ArrayExpression" ? first.elements : args;
  const command = staticCommand(at(source, argv, 0));

  if (command === undefined) {
    return false;
  }

  if (unsafeProcessCommand(command)) {
    return true;
  }

  const second = at(source, argv, 1);

  const shellArgs =
    second?.type === "ArrayExpression" ? second.elements : argv.slice(1);

  if (/(?:^|[/\\])kill$/u.test(command)) {
    const words = shellArgs.map(
      (_, index) => staticCommand(at(source, shellArgs, index)) ?? "$"
    );

    return unsafeProcessCommand([command, ...words].join(" "));
  }

  const option = staticStringOf(at(source, shellArgs, 0));

  return (
    shell.test(command) &&
    option !== undefined &&
    /^-[a-z]*c[a-z]*$/u.test(option) &&
    unsafeProcessCommand(staticCommand(at(source, shellArgs, 1)) ?? "")
  );
};

export const noManualTestProcessControlRule = defineRule({
  create(context) {
    const { sourceCode: source } = context;

    const report = (node: ESTree.Node) =>
      context.report({ messageId: "owned", node });

    return {
      CallExpression(node) {
        const { arguments: args, callee } = node;

        if (resolvesToProcessKill(source, callee)) {
          const pid = at(source, args, 0);
          const signal = at(source, args, 1);

          const group =
            (pid?.type === "Literal" &&
              Predicate.isNumber(pid.value) &&
              pid.value <= 0) ||
            (pid?.type === "UnaryExpression" && pid.operator === "-");

          if (group || signal?.type !== "Literal" || signal.value !== 0) {
            report(node);
          }
        } else if (
          resolvesToLauncher(source, callee) &&
          hasUnsafeCommand(source, args)
        ) {
          report(node);
        }
      },
      TaggedTemplateExpression(node) {
        const tag = importedReference(source, node.tag);

        if (
          (globalReference(source, node.tag)?.join(".") === "Bun.$" ||
            (tag?.module === "bun" && tag.path[0] === "$")) &&
          unsafeProcessCommand(staticCommand(node.quasi) ?? "")
        ) {
          report(node);
        }
      },
    };
  },
  meta: {
    messages: {
      owned:
        "Use runAsync for one-shot work or spawnOwned in test/process.ts for a long-lived child; only signal a process you own. Use process.kill(pid, 0) for liveness probes.",
    },
    type: "problem",
  },
});
