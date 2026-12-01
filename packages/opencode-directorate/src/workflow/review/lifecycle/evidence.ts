import { Schema } from "effect";

import { Entry } from "../../../feature/ledger/entry.ts";
import { Seal } from "../../../seal/record.ts";
import { Changes, isBaseSide, isSealedSide } from "../../../seal/region.ts";
import { depsOf } from "../../../seal/seal.ts";

export const CaptureEvidenceSchema = Schema.Struct({
  captured: Seal,
  changes: Changes,
});

const EvidenceEntrySchema = Schema.Struct({ entry: Entry });

export const movedUnder = <A extends typeof EvidenceEntrySchema.Type>(
  before: Seal,
  { captured, changes }: typeof CaptureEvidenceSchema.Type,
  rows: readonly A[]
) => {
  const changed = new Set(changes.files);

  const inChange = new Set(
    captured.files.filter((f) => f.isChanged).map((f) => f.path)
  );

  return rows.map((row) => {
    const { entry: e } = row;
    const hit = [...depsOf(e)].filter((d) => changed.has(d));

    const gone =
      isSealedSide(e.anchor.side) &&
      before.files.some((f) => f.path === e.anchor.path && f.isChanged) &&
      !inChange.has(e.anchor.path);

    const baseMoved = isBaseSide(e.anchor.side) && changes.baseMoved;

    const why =
      hit.length || gone || baseMoved
        ? { files: hit.join(", ") || "base moved", gone, hit: hit.length > 0 }
        : undefined;

    return { ...row, why };
  });
};

export class ReviewConflict extends Schema.TaggedError<
  ReviewConflict,
  { readonly brand: unique symbol }
>()("ReviewConflict", { message: Schema.String }) {}

export class TargetUnresolved extends Schema.TaggedError<
  TargetUnresolved,
  { readonly brand: unique symbol }
>()("TargetUnresolved", { message: Schema.String }) {}
