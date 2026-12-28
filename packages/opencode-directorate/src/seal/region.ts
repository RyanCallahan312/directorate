import { Struct, Schema } from "effect";

import { SessionIdSchema } from "#platform/host-id.ts";
import type { SessionId } from "#platform/host-id.ts";
import { Count } from "#platform/stored.ts";
import { SealIdSchema } from "#seal/seal-id.ts";
import type { SealId } from "#seal/seal-id.ts";

const list = Schema.Array;
const opt = Schema.optional;

export const SideSchema = Schema.Literals(["new", "old"]);

export type Side = typeof SideSchema.Type;

export const isBaseSide = Schema.is(SideSchema.pick(["old"]));

export const isSealedSide = Schema.is(SideSchema.pick(["new"]));

export const SIDE_NAMES = Schema.Record(SideSchema, Schema.String).make({
  new: "sealed",
  old: "base",
});

export const DispositionSchema = Schema.Literals([
  "reviewed",
  "skimmed",
  "skipped",
]);

export type Disposition = typeof DispositionSchema.Type;

export const isReviewed = Schema.is(DispositionSchema.pick(["reviewed"]));

export const FileStatusSchema = Schema.Literals([
  "added",
  "modified",
  "deleted",
  "renamed",
  "binary",
  "mode",
  "unchanged",
]);

const isDeletedStatus = Schema.is(FileStatusSchema.pick(["deleted"]));

const isUnchangedStatus = Schema.is(FileStatusSchema.pick(["unchanged"]));

const OwnerMarkSchema = Schema.Literal("owner");

export const isOwnerMark = Schema.is(OwnerMarkSchema);

const ReaderKeySchema = Schema.Union([OwnerMarkSchema, SessionIdSchema]);

const ReaderSchema = Schema.Struct({
  key: ReaderKeySchema,
  owner: Schema.Boolean,
});

export type Reader = typeof ReaderSchema.Type;

export const readerOf = (
  session: SessionId,
  ownerSession: SessionId | undefined
) =>
  ReaderSchema.make(
    session === ownerSession
      ? { key: OwnerMarkSchema.literal, owner: true }
      : { key: session, owner: false }
  );

export class Region extends Schema.Class<
  Region,
  { readonly brand: unique symbol }
>("directorate/Region")({
  disposition: opt(DispositionSchema),
  file: Schema.String,
  hunkStart: opt(Count),
  id: Schema.String,
  inherited: opt(SealIdSchema),
  key: opt(Schema.String),
  newEnd: Count,
  newLine: opt(Count),
  newStart: Count,
  note: opt(Schema.String),
  offsets: opt(Schema.Record(Schema.String, Count)),
  oldLine: opt(Count),
  ownerRead: opt(Schema.Boolean),
  patchEnd: Count,
  patchStart: Count,
  readBy: list(ReaderKeySchema),
  sectionStart: opt(Count),
}) {
  get chunkLines() {
    return this.patchStart === 0
      ? this.newEnd - this.newStart + 1
      : this.patchEnd - this.patchStart + 1;
  }

  get awaitsOwnerReview() {
    return !this.disposition && !(this.ownerRead === true);
  }

  awaitsReader(reader: Reader) {
    return reader.owner
      ? this.awaitsOwnerReview
      : !this.readBy.includes(reader.key);
  }

  get isRead() {
    return (
      (!this.disposition && Boolean(this.ownerRead)) ||
      isReviewed(this.disposition)
    );
  }

  get isInherited() {
    return this.isRead && this.inherited !== undefined;
  }

  get isPartiallyRead() {
    return (
      this.awaitsOwnerReview &&
      this.offsets?.[OwnerMarkSchema.literal] !== undefined
    );
  }

  shown(this: Region, reader: Reader, offset: number | undefined) {
    const priorOffset = this.offsets?.[reader.key];

    if (offset !== undefined) {
      return priorOffset === offset
        ? this
        : new Region(
            Struct.assign(this, {
              offsets: { ...this.offsets, [reader.key]: offset },
            })
          );
    }

    const hasReceipt = this.readBy.includes(reader.key);
    const reread = reader.owner && this.inherited !== undefined;

    if (
      hasReceipt &&
      (!reader.owner || this.ownerRead === true) &&
      priorOffset === undefined &&
      !reread
    ) {
      return this;
    }

    const { [reader.key]: cleared, ...remaining } = this.offsets ?? {};

    return new Region(
      Struct.assign(this, {
        inherited: reader.owner ? undefined : this.inherited,
        offsets: cleared === undefined ? this.offsets : remaining,
        ownerRead: reader.owner || this.ownerRead,
        readBy: hasReceipt ? this.readBy : [...this.readBy, reader.key],
      })
    );
  }

  mustSkim(disposition: Disposition) {
    return isReviewed(disposition) && !this.readBy.length;
  }

  disposed(this: Region, disposition: Disposition, note: string) {
    return this.disposition === disposition &&
      this.note === note &&
      this.inherited === undefined
      ? this
      : new Region(
          Struct.assign(this, { disposition, inherited: undefined, note })
        );
  }

  carrying(this: Region, earlier: Region, from: SealId) {
    return new Region(
      Struct.assign(this, {
        disposition: earlier.disposition,
        inherited: earlier.inherited ?? from,
        note: earlier.note,
        ownerRead: earlier.ownerRead,
        readBy: earlier.readBy,
      })
    );
  }
}

export class FileEntry extends Schema.Class<
  FileEntry,
  { readonly brand: unique symbol }
>("directorate/FileEntry")({
  added: Count,
  excluded: opt(Schema.String),
  oldPath: opt(Schema.String),
  path: Schema.String,
  removed: Count,
  status: FileStatusSchema,
}) {
  get isDeleted() {
    return isDeletedStatus(this.status);
  }

  get isChanged() {
    return !isUnchangedStatus(this.status);
  }
}

export class Changes extends Schema.Class<
  Changes,
  { readonly brand: unique symbol }
>("directorate/Changes")({
  baseMoved: Schema.Boolean,
  files: list(Schema.String),
  movedEvidence: opt(list(Schema.String)),
  unfetched: opt(Schema.String),
}) {
  get listed() {
    if (this.unfetched !== undefined && this.unfetched !== "") {
      return [`(${this.unfetched})`];
    }

    const baseMovedItems = this.baseMoved ? ["(base moved)"] : [];

    return [...new Set([...this.files, ...baseMovedItems])].toSorted();
  }
}

export class Anchor extends Schema.Class<
  Anchor,
  { readonly brand: unique symbol }
>("directorate/Anchor")({
  endLine: Count,
  line: Count,
  path: Schema.String,
  side: SideSchema,
}) {}
