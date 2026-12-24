import { Effect } from "effect";

import { IO_CONCURRENCY, sha256 } from "#platform/platform.ts";
import {
  exportSignatures,
  importSpecifiers,
  isCodeFile,
  resolveImport,
} from "#seal/caller-graph.ts";
import { sealedFile } from "#seal/content.ts";
import { ContentHashSchema, DeltaNode, unreadExports } from "#seal/graph.ts";
import type { Seal } from "#seal/record.ts";

const SIGNATURE_MAX_CHARS = 1024 * 1024;

const fileHashes = Effect.fnUntraced(function* fileHashes(seal: Seal) {
  const regions = Map.groupBy(seal.regions, (r) => r.file);

  const hashed = yield* Effect.forEach(
    seal.files,
    (f) => {
      const sealItems = seal.baseSigs ? [seal.baseSigs[f.path] ?? ""] : [];

      return sha256(
        [
          f.status,
          f.oldPath ?? "",
          f.excluded ?? "",
          ...sealItems,
          seal.sigs?.[f.path] ?? "",
          ...(regions.get(f.path) ?? []).map(
            // Why: a legacy region without a key cannot prove its content unchanged, so it never matches.
            (r) => r.key ?? `unkeyed:${seal.id}:${r.id}`
          ),
        ].join("\0")
      ).pipe(
        Effect.map((hash) => [f.path, ContentHashSchema.make(hash)] as const)
      );
    },
    { concurrency: IO_CONCURRENCY }
  );

  return Object.fromEntries(hashed);
});

/** Signatures and import edges of the changed code files; unchanged files of a whole-file target are not read again. */
const callerGraph = Effect.fnUntraced(function* callerGraph(seal: Seal) {
  const sealed = seal.files.filter(
    (f) =>
      f.isChanged &&
      !f.isDeleted &&
      !(f.excluded !== undefined && f.excluded !== "") &&
      isCodeFile(f.path)
  );

  const known = new Set(sealed.map((f) => f.path));

  const read = yield* Effect.forEach(
    sealed,
    Effect.fnUntraced(function* readSignatures(f) {
      const text = yield* sealedFile(seal, f.path).pipe(
        Effect.catch(() => Effect.undefined)
      );

      if (text === undefined || text.length > SIGNATURE_MAX_CHARS) {
        // Why: a file whose exports cannot be read never proves its signature unchanged.
        return {
          exports: unreadExports(seal.id, f.path),
          imports: [],
          path: f.path,
        };
      }

      const imports = importSpecifiers(text).flatMap(
        (specifier) => resolveImport(f.path, specifier, known) ?? []
      );

      return {
        exports: ContentHashSchema.make(
          yield* sha256(exportSignatures(text).join("\0"))
        ),
        imports: [...new Set(imports)].toSorted(),
        path: f.path,
      };
    }),
    { concurrency: IO_CONCURRENCY }
  );

  return {
    exports: Object.fromEntries(read.map((f) => [f.path, f.exports])),
    imports: Object.fromEntries(
      read.flatMap((f) => (f.imports.length ? [[f.path, f.imports]] : []))
    ),
  };
});

/** The seal's node in its re-check lineage, following `parent` when the seal re-checks it. */
const deltaNodeOf = Effect.fn("Directorate.deltaNode")(function* deltaNodeOf(
  seal: Seal,
  parent?: Seal
) {
  const lineage = parent?.delta;
  const { exports, imports } = yield* callerGraph(seal);

  return DeltaNode.make({
    baseSha: seal.baseSha,
    depth: parent ? (lineage?.depth ?? 0) + 1 : 0,
    exports,
    files: yield* fileHashes(seal),
    imports,
    headSha: seal.headSha,
    id: seal.id,
    parent: parent?.id,
    postImage: seal.postImage,
    root: lineage?.root ?? parent?.id ?? seal.id,
  });
});

/** The captured seal with its lineage node recorded before any reader is admitted, and that node. */
export const withDeltaNode = (seal: Seal, parent?: Seal) =>
  deltaNodeOf(seal, parent).pipe(
    Effect.map((node) => ({
      node,
      seal: seal.withContainment(seal.containment.withDelta(node)),
    }))
  );

/**
 * How a node differs from `parent` file by file and through caller edges; a parent recorded before lineage nodes or
 * signatures existed is hashed from its record.
 */
export const fileDelta = Effect.fn("Directorate.fileDelta")(function* fileDelta(
  node: DeltaNode,
  parent: Seal
) {
  const before =
    parent.delta?.exports === undefined
      ? yield* deltaNodeOf(parent)
      : parent.delta;

  return node.deltaFrom(before);
});
