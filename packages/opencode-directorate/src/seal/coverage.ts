import { Schema } from "effect";

import { Count } from "#platform/stored.ts";
import type { Seal } from "#seal/record.ts";
import { DispositionSchema, isReviewed, Region } from "#seal/region.ts";
import type { Disposition, Reader } from "#seal/region.ts";
import type { SealId } from "#seal/seal-id.ts";

const CHUNK_MAX_LINES = 600;

const isSkimmed = Schema.is(DispositionSchema.pick(["skimmed"]));

const isSkipped = Schema.is(DispositionSchema.pick(["skipped"]));

export class Shown extends Schema.Class<
  Shown,
  { readonly brand: unique symbol }
>("directorate/Shown")({
  complete: Schema.Boolean,
  id: Schema.String,
  missing: Schema.optionalKey(Schema.Boolean),
  next: Count,
}) {
  get canRecordProgress() {
    return !(this.missing === true);
  }
}

export const coverageSummary = (seal: Seal) => {
  const total = seal.regions.length;
  const skipped = seal.regions.filter((r) => isSkipped(r.disposition));
  const skimmed = seal.regions.filter((r) => isSkimmed(r.disposition));

  const assessed = seal.regions.filter(
    (r) => isReviewed(r.disposition) && !(r.ownerRead === true)
  );

  const read = seal.regions.filter((r) => r.isRead);
  const inherited = read.filter((r) => r.isInherited);
  const unread = seal.regions.filter((r) => r.awaitsOwnerReview);

  return {
    assessed: assessed.length,
    contextLimited: unread.filter((r) => r.isPartiallyRead),
    excluded: seal.files.filter(
      (f) => f.isChanged && f.excluded !== undefined && f.excluded !== ""
    ),
    fresh: read.length - inherited.length,
    inherited,
    read: read.length,
    skimmed,
    skipped,
    total,
    unread,
  };
};

const RegionRequestSchema = Schema.Struct({
  file: Schema.optional(Schema.String),
  ids: Schema.optional(Schema.Array(Schema.String)),
  partition: Schema.optional(Schema.Array(Region)),
});

const requestedRegionPool = (
  regions: readonly Region[],
  reader: Reader,
  { ids, file }: typeof RegionRequestSchema.Type
) => {
  if (ids !== undefined && ids.length > 0) {
    return regions.filter((r) => ids.includes(r.id));
  }

  if (file !== undefined && file !== "") {
    return regions.filter((r) => r.file === file);
  }

  return regions.filter((r) => r.awaitsReader(reader));
};

const firstRegionChunk = (pool: readonly Region[]) => {
  const picked: Region[] = [];
  let lines = 0;

  for (const r of pool) {
    if (picked.length && lines + r.chunkLines > CHUNK_MAX_LINES) {
      break;
    }

    picked.push(r);
    lines += r.chunkLines;
  }

  return picked;
};

export const nextRegions = (
  seal: Seal,
  reader: Reader,
  request: typeof RegionRequestSchema.Type
) => {
  const explicit = Boolean((request.ids?.length ?? 0) > 0 || request.file);

  const pool = requestedRegionPool(
    request.partition ?? seal.regions,
    reader,
    request
  );

  const picked = firstRegionChunk(pool);

  return {
    omitted: explicit ? pool.slice(picked.length).map((r) => r.id) : [],
    picked,
  };
};

const withChangedRegions = (seal: Seal, regions: readonly Region[]) =>
  regions.every((region, index) => region === seal.regions[index])
    ? seal
    : seal.withContainment(seal.containment.withRegions(regions));

export const markShown = (
  seal: Seal,
  shown: readonly Shown[],
  reader: Reader
) => {
  const byId = new Map(
    shown.flatMap((s) => (s.canRecordProgress ? [[s.id, s] as const] : []))
  );

  if (!byId.size) {
    return seal;
  }

  const regions = seal.regions.map((r) => {
    const s = byId.get(r.id);

    return s ? r.shown(reader, s.complete ? undefined : s.next) : r;
  });

  return withChangedRegions(seal, regions);
};

export const dispose = (
  seal: Seal,
  ids: readonly string[],
  disposition: Disposition,
  note: string
) => {
  const coerced: string[] = [];

  if (!ids.length) {
    return { coerced, seal };
  }

  const regions = seal.regions.map((r) => {
    if (!ids.includes(r.id)) {
      return r;
    }

    const mustSkim = r.mustSkim(disposition);

    if (mustSkim) {
      coerced.push(r.id);
    }

    return r.disposed(mustSkim ? "skimmed" : disposition, note);
  });

  return {
    coerced,
    seal: withChangedRegions(seal, regions),
  };
};

const pairEqualKeyOccurrences = (
  before: readonly Region[],
  after: readonly Region[]
) => {
  const byKey = Map.groupBy(before, (r) => r.key);

  return [...Map.groupBy(after, (r) => r.key)].flatMap(([key, captured]) => {
    const earlier =
      key !== undefined && key !== "" ? byKey.get(key) : undefined;

    if (earlier?.length !== captured.length) {
      return [];
    }

    return captured.flatMap((region, i) => {
      const prior = earlier[i];

      return prior ? [[region, prior] as const] : [];
    });
  });
};

const carryRegions = (
  from: readonly Region[],
  onto: readonly Region[],
  origin: SealId,
  keep: (r: Region) => boolean = () => true
) => {
  const matches = new Map(
    pairEqualKeyOccurrences(from, onto).filter(([, prior]) => keep(prior))
  );

  return onto.map((r) => {
    const p = matches.get(r);

    return p ? r.carrying(p, origin) : r;
  });
};

export const carryMarks = (
  seal: Seal,
  earlier: Seal,
  keep?: (r: Region) => boolean
) =>
  seal.withContainment(
    seal.containment.withRegions(
      carryRegions(earlier.regions, seal.regions, earlier.id, keep)
    )
  );
