import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";

import { Records as RecordStore } from "../../src/records/records.ts";

// The export fixture reads only app.version. The released worker supplies its own host.
export const exportHost = fromPartial<Plugin.Context>({
  app: { version: "wire-fixture" },
});

export { platformLayer } from "../../src/composition.ts";

export { LedgerJson } from "../../src/ledger/entry.ts";

export { SettingsStore } from "../../src/settings/settings.ts";

export { Host } from "../../src/platform/platform.ts";

export { ProcessIdentity } from "../../src/platform/process-identity.ts";

export { exportReview } from "../../src/records/export.ts";

export { ServerLease } from "../../src/records/lease.ts";

export { LEASE_FILE } from "../../src/records/lease/file.ts";

export {
  HeldElsewhere,
  LeaseGranted as Granted,
} from "../../src/records/lease/protocol.ts";

export { migrateRecords, migrateSealText } from "../../src/records/migrate.ts";

export {
  ActiveSeal,
  RecordCommit,
  RecordCreation,
  Records,
  RecordSettlement,
  ReportReader,
  StateRoot,
} from "../../src/records/records.ts";

export { SealJson } from "../../src/seal/record.ts";

export { storedArbitraries } from "../arbitraries.ts";

export const recordServices = RecordStore.services;
