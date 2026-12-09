import { Schema } from "effect";

import { Count } from "#platform/stored.ts";
import { SealIdSchema } from "#seal/seal-id.ts";
import { PostImageSchema } from "#seal/target.ts";

export const ContentHashSchema = Schema.String.pipe(
  Schema.brand("ContentHash")
);

export type ContentHash = typeof ContentHashSchema.Type;

const paths = Schema.Array(Schema.String);

/** How one node's sealed files compare with its parent's: cache hits, fresh reads, and files that left the change. */
export class FileDelta extends Schema.Class<
  FileDelta,
  { readonly brand: unique symbol }
>("directorate/FileDelta")({
  cached: paths,
  dropped: paths,
  fresh: paths,
}) {}

/**
 * One review pass in a re-check lineage: the immutable manifest of what its seal pinned, with a content hash per sealed
 * file. A re-check inherits receipts only where hashes match and reads the rest fresh.
 */
export class DeltaNode extends Schema.Class<
  DeltaNode,
  { readonly brand: unique symbol }
>("directorate/DeltaNode")({
  baseSha: Schema.String,
  depth: Count,
  files: Schema.Record(Schema.String, ContentHashSchema),
  headSha: Schema.String,
  id: SealIdSchema,
  parent: Schema.optional(SealIdSchema),
  postImage: PostImageSchema,
  root: SealIdSchema,
}) {
  deltaFrom(parent: DeltaNode) {
    const before = new Map(Object.entries(parent.files));
    const after = Object.entries(this.files);

    return FileDelta.make({
      cached: after
        .filter(([path, hash]) => before.get(path) === hash)
        .map(([path]) => path)
        .toSorted(),
      dropped: [...before.keys()]
        .filter((path) => !Object.hasOwn(this.files, path))
        .toSorted(),
      fresh: after
        .filter(([path, hash]) => before.get(path) !== hash)
        .map(([path]) => path)
        .toSorted(),
    });
  }
}

/** The optional `seal.json` field group that places a seal in its re-check lineage. */
export const DiffGraphLineage = Schema.Struct({
  delta: Schema.optional(DeltaNode),
});
