import { Effect, Layer } from "effect";

import { Host } from "../../src/platform/platform.ts";
import {
  shipStorage as shipReads,
  ShipWriter,
} from "../../src/workflow/ship/storage.ts";

export { LedgerJson } from "../../src/feature/ledger/entry.ts";

export { SettingsStore } from "../../src/feature/settings/settings.ts";

export { platformLayer } from "../../src/composition.ts";

export { SessionIdSchema } from "../../src/platform/host-id.ts";

export { ProcessIdentity } from "../../src/platform/process-identity.ts";

export { Host } from "../../src/platform/platform.ts";

export { exportReview } from "../../src/records/export.ts";

export { ServerLease } from "../../src/records/lease.ts";

export {
  HeldElsewhere,
  LeaseGranted as Granted,
} from "../../src/records/lease/protocol.ts";

export { LEASE_FILE } from "../../src/records/lease/file.ts";

export {
  ActiveSeal,
  Records,
  RecordWrites,
  ReportPublication,
  StateRoot,
} from "../../src/records/records.ts";

export const pendingJournalMethod = "applyPendingJournal";

export { SealJson } from "../../src/seal/record.ts";

export { BindingIntent } from "../../src/workflow/review/binding/intent.ts";

export { HandoverSchema } from "../../src/workflow/ship/protocol.ts";

export type { ShipState } from "../../src/workflow/ship/state.ts";

export const shipStorage = (host: Host["Service"]) => {
  const writer = ShipWriter.layer.pipe(
    Layer.provide(Layer.succeed(Host, host))
  );

  const write = (...args: Parameters<ShipWriter["Service"]["commit"]>) =>
    ShipWriter.use((store) => store.commit(...args)).pipe(
      Effect.provide(writer)
    );

  const intend = (
    ...args: Parameters<ShipWriter["Service"]["recordAttachIntent"]>
  ) =>
    ShipWriter.use((store) => store.recordAttachIntent(...args)).pipe(
      Effect.provide(writer)
    );

  return { ...shipReads(host), intend, write };
};

export { shipHandover, storedArbitraries } from "../arbitraries.ts";
