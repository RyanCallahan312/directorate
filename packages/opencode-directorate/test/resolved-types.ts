import assert from "node:assert/strict";

import { SymbolFlags } from "tsrs/async";
import type { Project, Symbol as CompilerSymbol, Type } from "tsrs/async";

export const standardLibrary = (file: string) =>
  /\/(?:lib|@tsrs\/[^/]+)\/lib\.[\w.-]+\.d\.ts$/u.test(file);

type Checker = Project["checker"];

export const unalias = async (checker: Checker, symbol: CompilerSymbol) =>
  symbol.flags === SymbolFlags.Alias
    ? await checker.getAliasedSymbol(symbol)
    : symbol;

export const exportedSymbol = async (
  project: Project,
  file: string,
  name: string
) => {
  const module = await project.checker.getSymbolOfSourceFile(file);
  assert.ok(module, `Missing module ${file}`);
  const symbol = await project.checker.getMemberInModuleExports(module, name);
  assert.ok(symbol, `Missing export ${name} in ${file}`);

  return await unalias(project.checker, symbol);
};

export const memberType = async (
  checker: Checker,
  type: Type,
  name: string
) => {
  const member = await type.getProperty(name);
  assert.ok(member, `Missing boundary member ${name}`);

  return await checker.getTypeOfSymbol(member);
};

export const typeArguments = async (checker: Checker, type: Type) =>
  type.isTypeReference()
    ? await checker.getTypeArguments(type)
    : await Promise.resolve([]);

interface ResolvedType {
  readonly aliasOrigin: string | undefined;
  readonly type: Type;
  readonly symbol: CompilerSymbol | undefined;
  readonly origin: string;
  readonly trail: string;
}

interface WalkPolicy {
  readonly inspect: (node: ResolvedType) => Promise<boolean> | boolean;
  readonly inspectMember?: (
    node: ResolvedType,
    member: CompilerSymbol
  ) => Promise<boolean>;
  readonly inspectIndex?: (node: ResolvedType, readonly: boolean) => void;
}

const relatedTypes = async (type: Type) => {
  if (type.isUnionType() || type.isIntersectionType()) {
    return await type.getTypes();
  }

  if (type.isConditionalType()) {
    return await Promise.all([type.getTrueType(), type.getFalseType()]);
  }

  if (type.isIndexedAccessType()) {
    return await Promise.all([type.getObjectType(), type.getIndexType()]);
  }

  return [];
};

export const walkResolvedTypes = async (
  checker: Checker,
  root: Type,
  label: string,
  policy: WalkPolicy
) => {
  const seen = new Set<number>();

  const visit = async (type: Type, trail: string): Promise<void> => {
    if (seen.has(type.id)) {
      return;
    }

    seen.add(type.id);

    const [symbol, alias] = await Promise.all([
      type.getSymbol(),
      type.getAliasSymbol(),
    ]);

    const aliasOrigin = alias?.declarations[0]?.path;
    const origin = symbol?.declarations[0]?.path ?? aliasOrigin ?? "";
    const node = { aliasOrigin, origin, symbol, trail, type };
    const inspectMembers = (await policy.inspect(node)) || type.isMappedType();
    const expandArguments = !type.isMappedType();

    const [parts, args, aliasArgs, constraint] = await Promise.all([
      relatedTypes(type),
      expandArguments ? typeArguments(checker, type) : [],
      inspectMembers ? [] : type.getAliasTypeArguments(),
      type.isTypeParameter()
        ? checker.getBaseConstraintOfType(type)
        : undefined,
    ]);

    await Promise.all([
      ...parts.map(async (part) => {
        await visit(part, trail);
      }),
      ...[...args, ...aliasArgs].map(async (arg, index) => {
        await visit(arg, `${trail}<${index + 1}>`);
      }),
      constraint === undefined
        ? undefined
        : visit(constraint, `${trail} constraint`),
    ]);

    if (!inspectMembers || !type.isObjectType()) {
      return;
    }

    const [members, signatures, constructors, indexes, bases] =
      await Promise.all([
        type.getProperties(),
        type.getCallSignatures(),
        type.getConstructSignatures(),
        type.getIndexInfos(),
        type.getBaseTypes(),
      ]);

    await Promise.all([
      ...members.map(async (member) => {
        if ((await policy.inspectMember?.(node, member)) !== false) {
          await visit(
            await checker.getTypeOfSymbol(member),
            `${trail}.${member.name}`
          );
        }
      }),
      ...[...signatures, ...constructors].map(async (signature) => {
        const [result, params, generics, receiver] = await Promise.all([
          signature.getReturnType(),
          signature.getParameters(),
          signature.getTypeParameters(),
          signature.getThisParameter(),
        ]);

        const visitReceiver = async () => {
          if (receiver) {
            await visit(
              await checker.getTypeOfSymbol(receiver),
              `${trail} this`
            );
          }
        };

        await Promise.all([
          visit(result, `${trail} return`),
          ...params.map(async (param) => {
            await visit(
              await checker.getTypeOfSymbol(param),
              `${trail} parameter ${param.name}`
            );
          }),
          ...generics.map(async (generic) => {
            await visit(generic, `${trail} type parameter`);
          }),
          visitReceiver(),
        ]);
      }),
      ...indexes.flatMap(({ keyType, valueType, isReadonly }) => {
        policy.inspectIndex?.(node, isReadonly);

        return [
          visit(keyType, `${trail} index key`),
          visit(valueType, `${trail} index value`),
        ];
      }),
      ...(bases ?? []).map(async (base) => {
        await visit(base, `${trail} base`);
      }),
    ]);
  };

  await visit(root, label);
};
