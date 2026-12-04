import { DateTime } from "effect";

import { Ledger } from "../src/feature/ledger/entry.ts";
import { Gates } from "../src/feature/report/directive.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { Seal } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { Target } from "../src/seal/target.ts";

/** A ledger with no entries and no notes. */
export const emptyLedger = Ledger.make({ entries: [], notes: [] });

const sealedAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

/** A seal with no files, regions, or runs; pass only the fields a test is about. */
export const bareSeal = (overrides: Partial<Parameters<typeof Seal.make>[0]>) =>
  Seal.make({
    baseSha: "base",
    budgetMinutes: 10,
    children: [],
    createdAt: sealedAt,
    deadline: sealedAt,
    deleted: [],
    description: "d",
    files: [],
    fingerprint: "f",
    gates: Gates.make({}),
    gen: 0,
    headSha: "head",
    id: SealIdSchema.make("directorate-20260101000000-abcdef"),
    mode: "default",
    owner: "directorate_liaison",
    ownerSession: SessionIdSchema.make("ses_lead"),
    pid: process.pid,
    postImage: "commit",
    refreshes: 0,
    regions: [],
    repo: "/test",
    target: Target.make({ kind: "auto" }),
    ...overrides,
  });
