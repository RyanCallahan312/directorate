import { Schema } from "effect";

import { SessionIdSchema } from "../platform/host-id.ts";
import type { SessionId } from "../platform/host-id.ts";
import { Count } from "../platform/stored.ts";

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
    return !this.disposition && !this.ownerRead;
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

  shown(reader: Reader, next: number, complete: boolean) {
    const offsets = { ...this.offsets, [reader.key]: next };

    if (!complete) {
      return new Region({ ...this, offsets });
    }

    return new Region({
      ...this,
      offsets,
      ownerRead: reader.owner || this.ownerRead,
      readBy: this.readBy.includes(reader.key)
        ? this.readBy
        : [...this.readBy, reader.key],
    });
  }

  mustSkim(disposition: Disposition) {
    return isReviewed(disposition) && !this.readBy.length;
  }

  disposed(disposition: Disposition, note: string) {
    return new Region({ ...this, disposition, note });
  }

  carrying(earlier: Region) {
    return new Region({
      ...this,
      disposition: earlier.disposition,
      note: earlier.note,
      ownerRead: earlier.ownerRead,
      readBy: earlier.readBy,
    });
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
  unfetched: opt(Schema.String),
}) {
  get listed() {
    if (this.unfetched) {
      return [`(${this.unfetched})`];
    }

    return [
      ...new Set([...this.files, ...(this.baseMoved ? ["(base moved)"] : [])]),
    ].toSorted();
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
