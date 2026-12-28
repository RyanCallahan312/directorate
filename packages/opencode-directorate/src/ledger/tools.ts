import type { FileSystem, Path } from "effect";

import { registerLedgerAdd } from "#ledger/add.ts";
import { registerLedgerList } from "#ledger/list.ts";
import { registerLedgerNote } from "#ledger/note.ts";
import { registerLedgerReturn } from "#ledger/return.ts";
import { registerLedgerVerdict } from "#ledger/verdict.ts";
import type { DefineTool, GitCommands, Host } from "#platform/platform.ts";
import type {
  CaptureArtifacts,
  RecordDiscovery,
  Records,
} from "#records/records.ts";
import type { ReviewDoor, SessionRouting } from "#seal/seal.ts";

export type DefineLedgerTool = DefineTool<
  | ReviewDoor
  | SessionRouting
  | Records
  | GitCommands
  | CaptureArtifacts
  | RecordDiscovery
  | Host
  | FileSystem.FileSystem
  | Path.Path
>;

export const ledgerTools = (tool: DefineLedgerTool) => {
  registerLedgerAdd(tool);
  registerLedgerVerdict(tool);
  registerLedgerReturn(tool);
  registerLedgerList(tool);
  registerLedgerNote(tool);
};
