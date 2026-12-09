import { Schema } from "effect";

import { Count } from "#platform/stored.ts";
import { SealIdSchema } from "#seal/seal-id.ts";
import { PostImageSchema } from "#seal/target.ts";

export const ContentHashSchema = Schema.String.pipe(
  Schema.brand("ContentHash")
);

export type ContentHash = typeof ContentHashSchema.Type;

/** The exports hash of a code file read whole that declares no export: SHA-256 of its empty signature list. */
export const NO_EXPORTS = ContentHashSchema.make(
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
);

const UNREAD_EXPORTS = "unread:";

/** The exports hash of a code file that could not be read whole: unique to its seal, so it never matches. */
export const unreadExports = (seal: string, path: string) =>
  ContentHashSchema.make(`${UNREAD_EXPORTS}${seal}:${path}`);

const paths = Schema.Array(Schema.String);

/**
 * How one node's sealed files compare with its parent's: cache hits, fresh reads, files that left the change, files
 * whose exported signatures moved, and unchanged callers of those files that must be read again.
 */
export class FileDelta extends Schema.Class<
  FileDelta,
  { readonly brand: unique symbol }
>("directorate/FileDelta")({
  cached: paths,
  callerStale: paths,
  dropped: paths,
  fresh: paths,
  signatureMoved: paths,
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
  exports: Schema.optional(Schema.Record(Schema.String, ContentHashSchema)),
  files: Schema.Record(Schema.String, ContentHashSchema),
  headSha: Schema.String,
  id: SealIdSchema,
  imports: Schema.optional(Schema.Record(Schema.String, paths)),
  parent: Schema.optional(SealIdSchema),
  postImage: PostImageSchema,
  root: SealIdSchema,
}) {
  importsOf(path: string) {
    return this.imports?.[path] ?? [];
  }

  /**
   * Whether `path` was read whole and declares at least one export. A hash is recorded for every inspected code file,
   * so its presence alone proves no public API.
   */
  declaresExports(path: string) {
    const hash = this.exports?.[path];

    return (
      hash !== undefined &&
      hash !== NO_EXPORTS &&
      !hash.startsWith(UNREAD_EXPORTS)
    );
  }

  /** Whether `path`'s exported signature differs from `parent`'s; a node without signatures proves nothing unchanged. */
  exportMovedFrom(parent: DeltaNode, path: string) {
    return (
      this.exports === undefined ||
      parent.exports === undefined ||
      this.exports[path] !== parent.exports[path]
    );
  }

  deltaFrom(parent: DeltaNode) {
    const before = new Map(Object.entries(parent.files));
    const after = Object.entries(this.files);

    const cached = after
      .filter(([path, hash]) => before.get(path) === hash)
      .map(([path]) => path)
      .toSorted();

    const dropped = [...before.keys()]
      .filter((path) => !Object.hasOwn(this.files, path))
      .toSorted();

    const fresh = after
      .filter(([path, hash]) => before.get(path) !== hash)
      .map(([path]) => path)
      .toSorted();

    const signatureMoved = [...fresh, ...dropped]
      .filter((path) => this.exportMovedFrom(parent, path))
      .toSorted();

    const moved = new Set(signatureMoved);

    return FileDelta.make({
      cached,
      callerStale: cached.filter((path) =>
        [...this.importsOf(path), ...parent.importsOf(path)].some((callee) =>
          moved.has(callee)
        )
      ),
      dropped,
      fresh,
      signatureMoved,
    });
  }
}

/** The optional `seal.json` field group that places a seal in its re-check lineage. */
export const DiffGraphLineage = Schema.Struct({
  delta: Schema.optional(DeltaNode),
});
