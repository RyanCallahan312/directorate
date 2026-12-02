import assert from "node:assert/strict";
import path from "node:path";

import {
  isClassDeclaration,
  isFunctionDeclaration,
  isIdentifier,
  isInterfaceDeclaration,
  isMethodDeclaration,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertySignatureDeclaration,
  isReturnStatement,
  isShorthandPropertyAssignment,
  isVariableDeclaration,
} from "typescript/unstable/ast";
import type { Expression, Node } from "typescript/unstable/ast";
import type { Project, Symbol as TsSymbol } from "typescript/unstable/sync";

import type { SemanticFile } from "./architecture-semantic-project.ts";

export type Family =
  | "binding"
  | "dispatch"
  | "external"
  | "observer"
  | "review"
  | "ship"
  | "station";

export type Mode = "inline" | "notify" | "wait";

export const askDag: ReadonlyMap<Family, readonly Family[]> = new Map<
  Family,
  readonly Family[]
>([
  ["binding", ["review", "ship"]],
  ["dispatch", ["review"]],
  ["external", ["binding", "review", "ship"]],
  ["observer", []],
  ["review", []],
  ["ship", ["review"]],
  ["station", ["binding", "review", "ship"]],
]);

export const familyOf = (file: string): Family => {
  if (file === "workflow/review/tools.ts") {
    return "external";
  }

  if (/^workflow\/review\/binding(?:[/.]|-)/u.test(file)) {
    return "binding";
  }

  if (/^workflow\/review\/observer(?:[/.]|-)/u.test(file)) {
    return "observer";
  }

  if (file.startsWith("workflow/review/")) {
    return "review";
  }

  if (file.startsWith("workflow/ship/")) {
    return "ship";
  }

  if (file.startsWith("platform/station")) {
    return "station";
  }

  if (file.startsWith("feature/dispatch/")) {
    return "dispatch";
  }

  return "external";
};

export const leafName = (node: Expression): string | undefined => {
  if (isPropertyAccessExpression(node)) {
    return node.name.text;
  }

  return isIdentifier(node) ? node.text : undefined;
};

const sessions = "seal/sessions.ts";
const bureau = "workflow/review/bureau.ts";
const binding = "workflow/review/binding.ts";
const shipOffice = "workflow/ship/office.ts";

export interface Capability {
  readonly name: string;
  readonly destination: Family;
  readonly mode: Mode | "post" | "door";
}

interface CapabilityAnchor {
  readonly names: readonly string[];
  readonly mode: Capability["mode"] | "adapter";
  readonly destination: Family | "local";
  readonly paths: readonly string[];
  readonly returned?: boolean;
  readonly shorthand?: boolean;
}

export const bindingTags = new Set([
  "RetireReplacedReview",
  "NotifySealedShip",
  "DetachedBindingMarker",
]);

export const capabilityAnchors: readonly CapabilityAnchor[] = [
  { destination: "review", mode: "post", names: ["post"], paths: [sessions] },
  {
    destination: "review",
    mode: "door",
    names: ["Mutate"],
    paths: [sessions],
  },
  {
    destination: "review",
    mode: "door",
    names: ["mutate"],
    paths: ["workflow/review/door-access.ts"],
  },
  {
    destination: "review",
    mode: "wait",
    names: ["capture"],
    paths: ["workflow/review/capture.ts"],
  },
  {
    destination: "review",
    mode: "wait",
    names: ["settingsLine"],
    paths: ["workflow/review/settings-line.ts"],
  },
  {
    destination: "review",
    mode: "wait",
    names: ["report", "autoReport"],
    paths: [sessions, bureau],
  },
  {
    destination: "review",
    mode: "wait",
    names: ["refresh"],
    paths: ["workflow/review/filing-channels.ts", bureau],
  },
  {
    destination: "review",
    mode: "wait",
    names: ["takeOrigin"],
    paths: [sessions],
  },
  {
    destination: "review",
    mode: "notify",
    names: ["reconcile"],
    paths: [sessions],
  },
  {
    destination: "ship",
    mode: "wait",
    names: ["sessionEvent"],
    paths: [shipOffice],
  },
  {
    destination: "binding",
    mode: "wait",
    names: ["start", "repairPendingIntents"],
    paths: [binding],
    returned: true,
  },
  {
    destination: "binding",
    mode: "wait",
    names: ["recovered"],
    paths: [binding],
  },
  {
    destination: "local",
    mode: "post",
    names: ["post"],
    paths: ["platform/mailroom/command-paths.ts"],
  },
  {
    destination: "local",
    mode: "wait",
    names: ["ask"],
    paths: ["platform/mailroom/command-paths.ts", "workflow/review/door.ts"],
  },
  {
    destination: "local",
    mode: "wait",
    names: ["tell"],
    paths: ["platform/mailroom/command-paths.ts"],
  },
  {
    destination: "local",
    mode: "wait",
    names: ["observe"],
    paths: ["platform/mailroom/keyed-actor-family.ts"],
  },
  {
    destination: "local",
    mode: "adapter",
    names: ["detach"],
    paths: ["platform/mailroom.ts"],
  },
  {
    destination: "review",
    mode: "adapter",
    names: ["behindInnerDoor"],
    paths: ["workflow/review/inner-door.ts"],
  },
  {
    destination: "review",
    mode: "adapter",
    names: ["shipStamp"],
    paths: ["workflow/review/lifecycle.ts"],
  },
  {
    destination: "ship",
    mode: "adapter",
    names: ["shipCapabilities"],
    paths: ["workflow/ship/logic.ts"],
  },
  {
    destination: "ship",
    mode: "adapter",
    names: ["registerShip"],
    paths: [shipOffice],
  },
  {
    destination: "ship",
    mode: "adapter",
    names: ["ShipStamp"],
    paths: ["workflow/ship/effect/stamp.ts"],
  },
  {
    destination: "review",
    mode: "adapter",
    names: ["close"],
    paths: [sessions],
  },
  {
    destination: "binding",
    mode: "adapter",
    names: ["clearWith"],
    paths: [sessions, "workflow/review/session-ports.ts"],
  },
  {
    destination: "binding",
    mode: "adapter",
    names: ["reviewTools", "repairPendingIntents"],
    paths: ["workflow/review/tools.ts"],
  },
  {
    destination: "binding",
    mode: "adapter",
    names: ["bindings"],
    paths: [binding],
  },
  {
    destination: "binding",
    mode: "adapter",
    names: [...bindingTags],
    paths: ["workflow/review/binding/ports.ts"],
  },
  {
    destination: "binding",
    mode: "adapter",
    names: ["bindingMachine"],
    paths: ["workflow/review/binding/machine/machine.ts"],
  },
  {
    destination: "binding",
    mode: "adapter",
    names: ["CommittedBindingSchema", "ValidatedBindingSchema"],
    paths: ["workflow/review/binding/protocol.ts"],
  },
  {
    destination: "binding",
    mode: "adapter",
    names: ["IntentRecoverySchema", "ShipNoticeSchema"],
    paths: ["workflow/review/binding/intent.ts"],
  },
  {
    destination: "ship",
    mode: "adapter",
    names: ["sealed"],
    paths: [shipOffice],
  },
  {
    destination: "station",
    mode: "adapter",
    names: ["stationDuties", "gap", "hear", "apply"],
    paths: ["platform/station/duties.ts"],
  },
  {
    destination: "station",
    mode: "adapter",
    names: ["missed"],
    paths: ["platform/station/duties.ts"],
    shorthand: true,
  },
  {
    destination: "review",
    mode: "adapter",
    names: ["applySessionEvent"],
    paths: ["feature/dispatch/events.ts"],
  },
  {
    destination: "review",
    mode: "adapter",
    names: ["tapWrite", "hookWrite", "awaitPostedWrite"],
    paths: ["feature/dispatch/post.ts"],
  },
  {
    destination: "review",
    mode: "adapter",
    names: ["autoReport"],
    paths: ["feature/report/filing.ts"],
  },
];

const namedDeclaration = (node: Node) =>
  isClassDeclaration(node) ||
  isFunctionDeclaration(node) ||
  isVariableDeclaration(node) ||
  isInterfaceDeclaration(node) ||
  isMethodDeclaration(node) ||
  isParameterDeclaration(node) ||
  isPropertyAssignment(node) ||
  isPropertySignatureDeclaration(node) ||
  isShorthandPropertyAssignment(node)
    ? node.name
    : undefined;

const handleKey = (handle: { path: string; index: number }) =>
  `${handle.path}:${handle.index}`;

export const resolveCapabilities = (
  project: Project,
  root: string,
  files: readonly SemanticFile[],
  anchors: readonly CapabilityAnchor[]
) => {
  const byFile = new Map(
    files.map((file) => [path.relative(root, file.source.fileName), file])
  );

  const operations = new Map<
    string,
    Pick<CapabilityAnchor, "destination" | "mode"> & Pick<Capability, "name">
  >();

  const namesToResolve = [];

  for (const {
    destination,
    mode,
    names,
    paths,
    returned,
    shorthand,
  } of anchors) {
    for (const name of names) {
      for (const file of paths) {
        const nodes = byFile.get(file)?.nodes ?? [];

        const ids = nodes.flatMap((node) => {
          if (shorthand && !isShorthandPropertyAssignment(node)) {
            return [];
          }

          if (
            returned &&
            (!isPropertyAssignment(node) ||
              !isReturnStatement(node.parent.parent))
          ) {
            return [];
          }

          const id = namedDeclaration(node);

          return id && isIdentifier(id) && id.text === name ? [id] : [];
        });

        namesToResolve.push({ destination, file, ids, mode, name });
      }
    }
  }

  const resolved = project.checker.getSymbolAtLocation(
    namesToResolve.flatMap(({ ids }) => ids)
  );

  let offset = 0;

  for (const { destination, file, ids, mode, name } of namesToResolve) {
    const handles = resolved
      .slice(offset, offset + ids.length)
      .flatMap((symbol) => symbol?.declarations ?? []);

    offset += ids.length;
    assert.ok(
      handles.length > 0,
      `Missing capability declaration ${file}#${name}; update capabilityAnchors when moving or retiring it`
    );

    for (const handle of handles) {
      operations.set(handleKey(handle), {
        destination,
        mode,
        name: name === "Mutate" ? "mutate" : name,
      });
    }
  }

  return operations;
};

export const registeredCapability = (
  symbol: TsSymbol | undefined,
  operations: ReturnType<typeof resolveCapabilities>
) => {
  for (const handle of symbol?.declarations ?? []) {
    const capability = operations.get(handleKey(handle));

    if (capability) {
      return capability;
    }
  }
};
