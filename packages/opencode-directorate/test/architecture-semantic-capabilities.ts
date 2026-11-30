import {
  isIdentifier,
  isPropertyAccessExpression,
} from "typescript/unstable/ast";
import type { Expression } from "typescript/unstable/ast";
import type { Symbol as TsSymbol } from "typescript/unstable/sync";

import { declarationIn } from "./architecture-semantic-project.ts";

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

const sessions = /\/seal\/sessions\.ts$/u;
const bureau = /\/workflow\/review\/bureau\.ts$/u;
const binding = /\/workflow\/review\/binding\.ts$/u;
const shipOffice = /\/workflow\/ship\/office\.ts$/u;
const mailroom = /\/platform\/mailroom\.ts$/u;

interface Capability {
  readonly name: string;
  readonly destination: Family;
  readonly mode: Mode | "post" | "door";
}

const capabilities = [
  { destination: "review", mode: "post", names: ["post"], paths: [sessions] },
  {
    destination: "review",
    mode: "door",
    names: ["Mutate", "mutate"],
    paths: [sessions, bureau],
  },
  {
    destination: "review",
    mode: "wait",
    names: ["capture", "settingsLine", "refresh"],
    paths: [bureau],
  },
  {
    destination: "review",
    mode: "wait",
    names: ["report", "autoReport"],
    paths: [sessions, bureau],
  },
  {
    destination: "review",
    mode: "notify",
    names: ["reconcile"],
    paths: [sessions, bureau],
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
    names: ["start", "recover", "recovered"],
    paths: [binding],
  },
] satisfies readonly {
  names: readonly string[];
  mode: Capability["mode"];
  destination: Family;
  paths: readonly RegExp[];
}[];

export const operation = (
  symbol: TsSymbol | undefined,
  caller: Family
): Capability | undefined => {
  if (!symbol) {
    return undefined;
  }

  const { name } = symbol;

  const capability = capabilities.find(
    ({ names, paths }) =>
      names.includes(name) && paths.some((path) => declarationIn(symbol, path))
  );

  if (capability) {
    return {
      destination: capability.destination,
      mode: capability.mode,
      name: name === "Mutate" ? "mutate" : name,
    };
  }

  if (caller !== "external" && declarationIn(symbol, mailroom)) {
    if (name === "post") {
      return { destination: caller, mode: "post", name };
    }

    if (["ask", "tell", "observe"].includes(name)) {
      return { destination: caller, mode: "wait", name };
    }
  }

  return undefined;
};
