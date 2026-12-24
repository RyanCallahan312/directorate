import assert from "node:assert/strict";
import path from "node:path";

import { SymbolFlags, TypeFlags } from "tsrs/async";
import type { Project, Type } from "tsrs/async";

import type { ResolvedCall } from "./port-policy.ts";
import {
  exportedSymbol,
  memberType,
  standardLibrary,
  walkResolvedTypes,
} from "./resolved-types.ts";

export const exportedValueType = async (
  project: Project,
  root: string,
  file: string,
  name: string
) =>
  await project.checker.getTypeOfSymbol(
    await exportedSymbol(project, path.join(root, file), name)
  );

const collectionMutators = new Map([
  ["push", "Array"],
  ["set", "Map"],
  ["add", "Set"],
]);

export const readonlyViolations = async (
  project: Project,
  type: Type,
  label: string,
  data = false
) => {
  const { checker } = project;
  const violations = new Set<string>();
  await walkResolvedTypes(checker, type, label, {
    async inspect({ origin, symbol, trail, type: current }) {
      const name = symbol?.name ?? "";

      if (standardLibrary(origin) && ["Array", "Map", "Set"].includes(name)) {
        violations.add(`${trail} exposes mutable ${name}`);
      } else if (current.isTupleType()) {
        const tuple = await current.getTarget();

        if (!tuple.readonly) {
          violations.add(`${trail} exposes mutable tuple`);
        }
      }

      // Foreign library internals are not Directorate data. The walker still
      // visits type arguments such as the success channel of Effect or Set items.
      return (
        !standardLibrary(origin) &&
        !origin.includes("/node_modules/") &&
        !current.isTupleType() &&
        !current.isIntersectionType()
      );
    },
    async inspectMember({ trail }, member) {
      const collection = collectionMutators.get(member.name);

      if (
        collection !== undefined &&
        collection !== "" &&
        member.declarations.some(({ path: file }) => standardLibrary(file))
      ) {
        violations.add(`${trail} exposes mutable ${collection}`);
      }

      if (
        member.declarations.some(({ path: file }) =>
          file.includes("/node_modules/")
        )
      ) {
        return false;
      }

      const method = [
        SymbolFlags.Method,
        SymbolFlags.Method + SymbolFlags.Transient,
      ].includes(member.flags);

      if (data && !method && !(await checker.isReadonlySymbol(member))) {
        violations.add(`${trail}.${member.name} is writable`);
      }

      return !data || !method;
    },
    inspectIndex({ trail }, isReadonly) {
      if (data && !isReadonly) {
        violations.add(`${trail} exposes a writable index signature`);
      }
    },
  });

  return [...violations].toSorted();
};

export const brandViolation = async (
  project: Project,
  type: Type,
  canonical: Type,
  label: string,
  name: string
): Promise<string | undefined> => {
  const { checker } = project;
  const actual = await type.getNonNullableType();
  const plain = await checker.getStringType();

  if (
    [TypeFlags.Any, TypeFlags.Never].some(
      (flag) => actual.flags === flag || canonical.flags === flag
    ) ||
    !(await checker.isTypeAssignableTo(canonical, plain)) ||
    !(await canonical.getProperty("~effect/Brand")) ||
    !(await checker.isTypeAssignableTo(actual, canonical))
  ) {
    return `${label} must preserve canonical ${name}`;
  }

  return undefined;
};

const brandOwners = {
  CallId: "platform/host-id.ts",
  RequestId: "platform/mailroom/reply-channel.ts",
  SealId: "seal/seal-id.ts",
  SessionId: "platform/host-id.ts",
} as const;

type BrandName = keyof typeof brandOwners;

export const namedBrand = async (
  project: Project,
  root: string,
  brand: BrandName
) =>
  await project.checker.getDeclaredTypeOfSymbol(
    await exportedSymbol(project, path.join(root, brandOwners[brand]), brand)
  );

const storedSurfaces = [
  ["seal/record.ts", "SealJson"],
  ["ledger/entry.ts", "LedgerJson"],
  ["settings/file.ts", "SettingsJson"],
  ["records/journal.ts", "PendingCommit"],
  ["records/lease/file.ts", "StoredLease"],
  ["records/export.ts", "ExportManifest"],
] as const;

interface Surface {
  readonly name: string;
  readonly type: Type;
}

export const persistedSurfaces = async (
  project: Project,
  root: string
): Promise<Surface[]> =>
  await Promise.all(
    storedSurfaces.map(async ([file, name]) => ({
      name,
      type: await memberType(
        project.checker,
        await exportedValueType(project, root, file, name),
        "Type"
      ),
    }))
  );

export const machineContexts = async (
  project: Project,
  calls: readonly ResolvedCall[]
) => {
  const { checker } = project;

  return await Promise.all(
    calls
      .values()
      .filter(
        ({ api }) =>
          api.name === "setupEffect" &&
          api.declarations.some(({ path: file }) =>
            /\/node_modules\/@xstate\/effect\//u.test(file)
          )
      )
      .map(async ({ call, file }): Promise<Surface> => {
        const [config] = call.arguments;
        assert.ok(config, `Missing setupEffect config in ${file}`);

        const schemas = await memberType(
          checker,
          await checker.getTypeAtLocation(config),
          "schemas"
        );

        const context = await memberType(checker, schemas, "context");

        return {
          name: `${file} context`,
          type: await memberType(checker, context, "Type"),
        };
      })
  );
};

// Brand requirements identify fields by boundary and path: a generic `id`
// property may be a seal, session, request, or plain host identifier.
const dataBrands: readonly [
  surface: string,
  field: string,
  brand: BrandName,
][] = [
  ["SealJson", "id", "SealId"],
  ["SealJson", "ownerSession", "SessionId"],
  ["review/machine/machine.ts context", "id", "SealId"],
  [
    "platform/mailroom/pump/machine/machine.ts context",
    "cancelled",
    "RequestId",
  ],
  ["review/binding/machine.ts context", "session", "SessionId"],
];

export const dataBrandViolations = async (
  project: Project,
  root: string,
  surfaces: readonly Surface[]
) =>
  await Promise.all(
    dataBrands.map(async ([surface, field, brand]) => {
      const found = surfaces.find(({ name }) => name === surface);
      assert.ok(found, `Missing branded boundary ${surface}`);

      return await brandViolation(
        project,
        await memberType(project.checker, found.type, field),
        await namedBrand(project, root, brand),
        `${surface}.${field}`,
        brand
      );
    })
  );

const portBrands: readonly [
  port: string,
  method: string,
  parameter: number,
  brand: BrandName,
][] = [
  ["LaunchOrigins", "launch", 0, "CallId"],
  ["LaunchOrigins", "launch", 1, "SealId"],
  ["LaunchOrigins", "launch", 2, "SessionId"],
  ["LaunchOrigins", "takeOrigin", 0, "CallId"],
  ["ReviewObservation", "observe", 0, "SealId"],
  ["ReviewDoor", "sealFor", 0, "SessionId"],
  ["ReviewDoor", "sealFor", 1, "SealId"],
  ["SessionRouting", "hintSession", 0, "SessionId"],
  ["SessionRouting", "hintSession", 1, "SealId"],
  ["SessionMarkers", "removeMarkerIf", 0, "SessionId"],
  ["SessionMarkers", "removeMarkerIf", 1, "SealId"],
  ["ActiveSeal", "claimed", 0, "SealId"],
];

export const portBrandViolations = async (
  project: Project,
  root: string,
  ports: readonly Surface[]
) =>
  await Promise.all(
    portBrands.map(async ([port, method, parameter, brand]) => {
      const found = ports.find(({ name }) => name === port);
      assert.ok(found, `Missing branded port ${port}`);
      const callable = await memberType(project.checker, found.type, method);
      const signatures = await callable.getCallSignatures();
      assert.ok(
        signatures.length,
        `Missing call signature for ${port}.${method}`
      );

      return await Promise.all(
        signatures.map(async (signature) => {
          const parameters = await signature.getParameters();
          const param = parameters[parameter];
          assert.ok(
            param,
            `Missing parameter ${parameter + 1} for ${port}.${method}`
          );

          return await brandViolation(
            project,
            await project.checker.getTypeOfSymbol(param),
            await namedBrand(project, root, brand),
            `${port}.${method} parameter ${param.name}`,
            brand
          );
        })
      );
    })
  );
