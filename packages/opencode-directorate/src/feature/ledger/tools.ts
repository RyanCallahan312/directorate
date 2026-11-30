import type { FileSystem, Path } from "effect";

import type { DefineTool, GitCommands, Host } from "../../platform/platform.ts";
import type {
  CaptureArtifacts,
  RecordDiscovery,
  Records,
} from "../../records/records.ts";
import type { ReviewDoor, SessionRouting } from "../../seal/seal.ts";
import { registerLedgerAdd } from "./add.ts";
import { registerLedgerList } from "./list.ts";
import { registerLedgerNote } from "./note.ts";
import { registerLedgerVerdict } from "./verdict.ts";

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
  registerLedgerList(tool);
  registerLedgerNote(tool);
};
