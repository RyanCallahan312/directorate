// Directorate dossier (ledger) tools: candidate findings filed as they are found, verdicts from a different session, and notes.
import type { FileSystem, Path } from "effect";

import type { DefineTool, Git, Host } from "../../platform/platform.ts";
import type { Records } from "../../records/records.ts";
import type { Sessions } from "../../seal/seal.ts";
import { registerLedgerAdd } from "./add.ts";
import { registerLedgerList } from "./list.ts";
import { registerLedgerNote } from "./note.ts";
import { registerLedgerVerdict } from "./verdict.ts";

export type DefineLedgerTool = DefineTool<
  Sessions | Records | Git | Host | FileSystem.FileSystem | Path.Path
>;

export const ledgerTools = (tool: DefineLedgerTool) => {
  registerLedgerAdd(tool);
  registerLedgerVerdict(tool);
  registerLedgerList(tool);
  registerLedgerNote(tool);
};
