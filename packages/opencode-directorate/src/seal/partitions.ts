import { Schema } from "effect";

import type { Seal } from "#seal/record.ts";
import type { Region } from "#seal/region.ts";

const PARTITION_LINES = 1500;
const PARTITION_REGIONS = 40;
const PREVIEW_LIMIT = 8;

export const PartitionNumberSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1)
);

/** Immutable geometry alone defines membership. Receipts, dispositions and worker order never renumber work. */
export const partitionsOf = (seal: Seal) => {
  const groups: Region[][] = [];
  let lines = 0;

  for (const region of seal.regions) {
    const last = groups.at(-1);

    if (
      !last ||
      last.length >= PARTITION_REGIONS ||
      lines + region.chunkLines > PARTITION_LINES
    ) {
      groups.push([region]);
      lines = region.chunkLines;
    } else {
      last.push(region);
      lines += region.chunkLines;
    }
  }

  return groups;
};

const describePartition = (seal: Seal, group: readonly Region[], n: number) => {
  const files = new Set(group.map((r) => r.file));

  const others = new Set(
    [...files]
      .flatMap((file) => seal.delta?.importsOf(file) ?? [])
      .filter((file) => !files.has(file))
  );

  const first = group[0]?.file;
  const last = group.at(-1)?.file;
  const unread = group.filter((r) => r.awaitsOwnerReview).length;

  return `${n}: ${first}${last === first ? "" : ` … ${last}`} · ${unread}/${group.length} pending${others.size ? ` · trace imports across partitions: ${[...others].slice(0, 3).join(", ")}` : ""}`;
};

export const inventory = (seal: Seal, full = false) => {
  const groups = partitionsOf(seal);
  const { target } = seal;

  return [
    `Scope: ${target.wholeFiles ? "whole files" : "changes only"} · ${target.kind} · paths: ${target.scope?.join(", ") ?? "all"} · excludes: ${target.exclude?.join(", ") ?? "none"} · untracked: ${target.untracked ? "included" : "excluded"}. Focus does not narrow coverage.`,
    groups.length === 0
      ? "Plan: no regions to partition."
      : `Plan: ${groups.length} partitions · one inventory of ${seal.regions.length} regions · one ${seal.budgetMinutes} min execution budget. Read with directorate_diff(partition: 1…${groups.length}); check callers and dependencies across partitions. Each Seat still reviews the full inventory.`,
    ...groups
      .slice(0, full ? groups.length : PREVIEW_LIMIT)
      .map((group, i) => describePartition(seal, group, i + 1)),
    !full && groups.length > PREVIEW_LIMIT
      ? "See directorate_ledger_list with readiness:true for the full plan."
      : "",
  ]
    .filter(Boolean)
    .join("\n");
};
