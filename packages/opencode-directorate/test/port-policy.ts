import assert from "node:assert/strict";
import path from "node:path";

import type { CallExpression } from "tsrs/ast";
import { isCallExpression } from "tsrs/ast/is";
import { TypeFlags } from "tsrs/async";
import type { Project, Symbol as CompilerSymbol, Type } from "tsrs/async";

import {
  relativePosix,
  semanticFiles,
  toPosix,
} from "./arbitraries/project-sources.ts";
import {
  exportedSymbol,
  memberType,
  typeArguments,
  unalias,
  walkResolvedTypes,
} from "./resolved-types.ts";

interface Port {
  readonly name: string;
  readonly consumer: string;
  readonly provider: string;
  readonly scopedMember?: string;
}

// The consumer-owned service rows in ARCHITECTURE.md. `abandon` is wired as a
// registration callback through ReviewDoor, so it has no separate service key.
export const upwardPorts: readonly Port[] = [
  {
    name: "LaunchOrigins",
    consumer: "dispatch/ports.ts",
    provider: "review/bureau.ts",
  },
  {
    name: "ReviewObservation",
    consumer: "dispatch/ports.ts",
    provider: "review/bureau.ts",
  },
  {
    name: "ReviewDoor",
    consumer: "seal/sessions.ts",
    provider: "review/bureau.ts",
  },
  {
    name: "SessionRouting",
    consumer: "seal/sessions.ts",
    provider: "review/bureau.ts",
  },
  {
    name: "ActiveSeal",
    consumer: "records/active-seal.ts",
    provider: "review/bureau.ts",
  },
  {
    name: "SessionMarkers",
    consumer: "review/session-ports.ts",
    provider: "review/bureau.ts",
  },
  {
    name: "StationDuties",
    consumer: "platform/station/duties.ts",
    provider: "index.ts",
    scopedMember: "acquire",
  },
  {
    name: "ActivationAdmission",
    consumer: "platform/host/services.ts",
    provider: "platform/station.ts",
  },
];

export const effectOrigin = (file: string, module: string) =>
  file.includes("/node_modules/effect/") &&
  path
    .basename(file)
    .replace(/(?:\.d)?\.ts$/u, "")
    .toLowerCase() === module.toLowerCase();

export const xstateOrigin = (file: string) =>
  /\/node_modules\/(?:xstate|@xstate\/effect)\//u.test(file);

export interface ResolvedCall {
  readonly call: CallExpression;
  readonly api: CompilerSymbol;
  readonly file: string;
}

export const resolvedCalls = async (project: Project, root: string) => {
  const sources = await semanticFiles(project, root);
  const calls = sources.flatMap(({ nodes }) => nodes.filter(isCallExpression));

  const symbols = await project.checker.getSymbolAtLocation(
    calls.map(({ expression }) => expression)
  );

  const resolved = await Promise.all(
    calls.map(async (call, index): Promise<ResolvedCall | undefined> => {
      const symbol = symbols[index];

      return (
        symbol && {
          api: await unalias(project.checker, symbol),
          call,
          file: relativePosix(root, call.getSourceFile().fileName),
        }
      );
    })
  );

  return resolved.filter((call) => call !== undefined);
};

export const isEffectApi = (
  symbol: CompilerSymbol,
  module: string,
  names: readonly string[]
) =>
  names.includes(symbol.name) &&
  symbol.declarations.some(({ path: file }) => effectOrigin(file, module));

const bindingKind = (
  symbol: CompilerSymbol
): "effect" | "factory" | "value" | undefined => {
  if (isEffectApi(symbol, "Layer", ["effect"])) {
    return "effect";
  }

  if (isEffectApi(symbol, "Layer", ["sync"])) {
    return "factory";
  }

  if (
    isEffectApi(symbol, "Layer", ["succeed"]) ||
    isEffectApi(symbol, "Context", ["make", "add"]) ||
    isEffectApi(symbol, "Effect", ["provideService"])
  ) {
    return "value";
  }

  return undefined;
};

const provides = async (
  project: Project,
  type: Type,
  module: "Effect" | "Layer",
  position: number
): Promise<Type | undefined> => {
  const symbol = await type.getSymbol();

  if (
    !(
      symbol?.declarations.some(({ path: file }) =>
        effectOrigin(file, module)
      ) === true
    )
  ) {
    return undefined;
  }

  const argumentsOfType = await typeArguments(project.checker, type);

  return argumentsOfType[position];
};

export const resolvePort = async (
  project: Project,
  root: string,
  port: Port
) => {
  const symbol = await exportedSymbol(
    project,
    path.join(root, port.consumer),
    port.name
  );

  const type = await project.checker.getTypeOfSymbol(symbol);

  return {
    ...port,
    contract: await memberType(project.checker, type, "Service"),
    symbol,
  };
};

const scopeViolations = async (
  project: Project,
  port: Awaited<ReturnType<typeof resolvePort>>
) => {
  const { checker } = project;
  const violations = new Set<string>();
  const members = await port.contract.getProperties();

  await Promise.all(
    members.map(async (member) => {
      if (member.name === port.scopedMember) {
        return;
      }

      const label = `${port.name}.${member.name}`;
      await walkResolvedTypes(
        checker,
        await checker.getTypeOfSymbol(member),
        label,
        {
          inspect({ origin, symbol }) {
            if (symbol?.name === "Scope" && effectOrigin(origin, "Scope")) {
              violations.add(`${label} leaks Scope.Scope`);
            }

            return !origin.includes("/node_modules/");
          },
        }
      );
    })
  );

  return [...violations];
};

const providerContract = async (
  project: Project,
  type: Type,
  kind: NonNullable<ReturnType<typeof bindingKind>>
) => {
  if (kind === "effect") {
    return await provides(project, type, "Effect", 0);
  }

  if (kind === "factory") {
    const [signature] = await type.getCallSignatures();

    return await signature?.getReturnType();
  }

  return type;
};

export const portViolations = async (
  project: Project,
  root: string,
  calls: readonly ResolvedCall[],
  ports: readonly Port[] = upwardPorts
) => {
  const { checker } = project;

  const declared = await Promise.all(
    ports.map(async (port) => await resolvePort(project, root, port))
  );

  const byId = new Map(declared.map((port) => [port.symbol.id, port]));
  const bindings = new Map<number, Set<string>>();
  const violations: string[] = [];

  await Promise.all(
    declared.map(async (port) => {
      const [declaration] = port.symbol.declarations;

      if (
        declaration === undefined ||
        toPosix(declaration.path) !==
          toPosix(
            project.program.getCanonicalFileName(path.join(root, port.consumer))
          )
      ) {
        violations.push(`${port.name} must be declared in ${port.consumer}`);

        return;
      }

      const node = await declaration.resolve();
      assert.ok(node);

      const declaredAsService = calls.some(
        ({ api, call, file: source }) =>
          source === port.consumer &&
          call.pos >= node.pos &&
          call.end <= node.end &&
          isEffectApi(api, "Context", ["Service", "Reference"])
      );

      if (!declaredAsService) {
        violations.push(
          `${port.name} must be declared with Effect Context.Service or Context.Reference`
        );
      }
    })
  );

  await Promise.all(
    calls.map(async ({ api, call, file }) => {
      const kind = bindingKind(api);

      if (kind === undefined) {
        return;
      }

      const keys = await checker.getSymbolAtLocation(
        call.arguments.slice(0, 2)
      );

      await Promise.all(
        keys.map(async (key, index) => {
          if (key === undefined) {
            return;
          }

          const symbol = await unalias(checker, key);
          const port = byId.get(symbol.id);

          const value =
            call.arguments[index + 1] ??
            (isCallExpression(call.parent) && call.parent.expression === call
              ? call.parent.arguments[0]
              : undefined);

          if (port === undefined || value === undefined) {
            return;
          }

          const providers = bindings.get(symbol.id) ?? new Set();
          providers.add(file);
          bindings.set(symbol.id, providers);

          const supplied = await checker.getTypeAtLocation(value);
          const contract = await providerContract(project, supplied, kind);

          if (
            contract === undefined ||
            contract.flags === TypeFlags.Any ||
            contract.flags === TypeFlags.Never ||
            !(await checker.isTypeAssignableTo(contract, port.contract))
          ) {
            violations.push(`${file} supplies an incompatible ${port.name}`);
          }
        })
      );
    })
  );

  for (const port of declared) {
    const providers = bindings.get(port.symbol.id);

    if (providers?.size !== 1 || !providers.has(port.provider)) {
      const providersItems = providers ?? [];
      violations.push(
        `${port.name} providers must be exactly ${port.provider}; found ${[...providersItems].toSorted().join(", ") || "none"}`
      );
    }
  }

  const scoped = await Promise.all(
    declared.map(async (port) => await scopeViolations(project, port))
  );

  return [...violations, ...scoped.flat()].toSorted();
};

export const layerOutputViolations = async (project: Project, root: string) => {
  const { checker } = project;
  const review = "review/bureau.ts";

  const layer = await exportedSymbol(
    project,
    path.join(root, review),
    "reviewLayer"
  );

  const output = await provides(
    project,
    await checker.getTypeOfSymbol(layer),
    "Layer",
    0
  );

  const services =
    output?.isUnionType() === true ? await output.getTypes() : [output];

  const symbols = await Promise.all(
    services.map(async (type) => await type?.getSymbol())
  );

  const supplied = new Set(symbols.map((symbol) => symbol?.id));

  const expected = await Promise.all(
    upwardPorts
      .values()
      .filter(({ provider }) => provider === review)
      .map(async (port) => await resolvePort(project, root, port))
  );

  return expected
    .values()
    .filter(({ symbol }) => !supplied.has(symbol.id))
    .map(({ name }) => `reviewLayer does not provide ${name}`)
    .toArray();
};
