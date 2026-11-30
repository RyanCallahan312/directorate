import { Schema } from "effect";

import { nextRegions } from "./coverage.ts";
import type { Seal } from "./record.ts";
import type { Reader } from "./region.ts";

export class DiffPageRequest extends Schema.Class<
  DiffPageRequest,
  { readonly brand: unique symbol }
>("directorate/DiffPageRequest")({
  file: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  regions: Schema.optional(Schema.Array(Schema.String)),
}) {
  select(seal: Seal, reader: Reader) {
    return nextRegions(seal, reader, { file: this.file, ids: this.regions });
  }

  acceptsBodyOffset(seal: Seal) {
    return (
      this.from === undefined ||
      Boolean(seal.reportedAt && this.regions?.length === 1)
    );
  }

  get firstBodyOffset() {
    return this.from === undefined ? undefined : this.from - 1;
  }

  get emptyText() {
    return this.regions?.length || this.file
      ? "No matching regions."
      : "All regions have been read.";
  }
}
