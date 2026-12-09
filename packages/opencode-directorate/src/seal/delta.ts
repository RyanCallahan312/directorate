import { Effect } from "effect";

import { IO_CONCURRENCY, sha256 } from "#platform/platform.ts";
import { ContentHashSchema, DeltaNode } from "#seal/graph.ts";
import type { Seal } from "#seal/record.ts";

const fileHashes = Effect.fnUntraced(function* fileHashes(seal: Seal) {
  const regions = Map.groupBy(seal.regions, (r) => r.file);

  const hashed = yield* Effect.forEach(
    seal.files,
    (f) =>
      sha256(
        [
          f.status,
          f.oldPath ?? "",
          f.excluded ?? "",
          seal.sigs?.[f.path] ?? "",
          ...(regions.get(f.path) ?? []).map(
            // Why: a legacy region without a key cannot prove its content unchanged, so it never matches.
            (r) => r.key ?? `unkeyed:${seal.id}:${r.id}`
          ),
        ].join("\0")
      ).pipe(Effect.map((hash) => [f.path, ContentHashSchema.make(hash)])),
    { concurrency: IO_CONCURRENCY }
  );

  return Object.fromEntries(hashed);
});

/** The seal's node in its re-check lineage, following `parent` when the seal re-checks it. */
export const deltaNodeOf = Effect.fn("Directorate.deltaNode")(
  function* deltaNodeOf(seal: Seal, parent?: Seal) {
    const lineage = parent?.delta;

    return DeltaNode.make({
      baseSha: seal.baseSha,
      depth: parent ? (lineage?.depth ?? 0) + 1 : 0,
      files: yield* fileHashes(seal),
      headSha: seal.headSha,
      id: seal.id,
      parent: parent?.id,
      postImage: seal.postImage,
      root: lineage?.root ?? parent?.id ?? seal.id,
    });
  }
);

/** The captured seal with its lineage node recorded before any reader is admitted. */
export const withDeltaNode = (seal: Seal, parent?: Seal) =>
  deltaNodeOf(seal, parent).pipe(
    Effect.map((delta) =>
      seal.withContainment(seal.containment.withDelta(delta))
    )
  );

/** How `seal` differs from `parent` file by file; a parent sealed before lineage nodes existed is hashed from its record. */
export const fileDelta = Effect.fn("Directorate.fileDelta")(function* fileDelta(
  seal: Seal,
  parent: Seal
) {
  const node = seal.delta ?? (yield* deltaNodeOf(seal, parent));
  const before = parent.delta ?? (yield* deltaNodeOf(parent));

  return node.deltaFrom(before);
});
