import { DateTime, Effect, Schema } from "effect";

import {
  EntryIdSchema,
  Investigation,
  MissingEvidenceSchema,
} from "#ledger/entry.ts";
import type { Entry } from "#ledger/entry.ts";
import {
  activeAssignment,
  currentRun,
  AssignmentRefused,
  returnedFor,
} from "#ledger/investigation.ts";
import type { DefineLedgerTool } from "#ledger/tools.ts";
import { CallIdSchema } from "#platform/host-id.ts";
import { actorFromToolContext, optional, str } from "#platform/platform.ts";
import { sealIdOf } from "#records/records.ts";
import {
  checkEvidence,
  ReviewDoor,
  ToolCall,
  withBudgetFooter,
} from "#seal/seal.ts";

const ReturnInputSchema = Schema.Struct({
  call: CallIdSchema,
  needs: optional(
    Schema.NonEmptyArray(
      Schema.Struct({ id: EntryIdSchema, ...MissingEvidenceSchema.fields })
    )
  ),
  seal: str,
  unreached: optional(Schema.NonEmptyArray(EntryIdSchema)),
});

export const registerLedgerReturn = (tool: DefineLedgerTool) => {
  tool({
    description:
      "Compliance only. Return undecided entries from your verification call in one batch. For each needs item name the search or check, evidence refs (empty for a bounded negative search), missing fact, who can supply it and the next decisive check. Use unreached for IDs not examined. Entries stay open.",
    *execute(input, c, name) {
      const by = actorFromToolContext(c);
      const { call } = input;

      return yield* (yield* ReviewDoor).mutate(
        yield* sealIdOf(input.seal, "door"),
        ToolCall.make({ actor: by, tool: name }),
        ({ seal, ledger }) =>
          Effect.gen(function* recordReturns() {
            const run = activeAssignment(seal, by, call);

            if (!run) {
              return yield* new AssignmentRefused({
                message:
                  "Only Compliance with an active assignment for this call may return work.",
              });
            }

            const current = yield* ledger;
            const at = yield* DateTime.now;

            const rows = [
              ...(input.needs ?? []).map(({ id, ...search }) => ({
                id,
                search,
              })),
              ...(input.unreached ?? []).map((id) => ({
                id,
                search: undefined,
              })),
            ];

            if (!rows.length) {
              return yield* new AssignmentRefused({
                message: "Name at least one undecided or unreached entry.",
              });
            }

            const updated = new Map<Entry, Entry>();

            for (const { id, search } of rows) {
              const entry = current.entryById(id);

              if (entry?.isOpen !== true || currentRun(seal, entry) !== run) {
                return yield* new AssignmentRefused({
                  message: `${id} is not open and assigned to this call at its current revision.`,
                });
              }

              if (updated.has(entry) || returnedFor(seal, entry, run)) {
                return yield* new AssignmentRefused({
                  message: `${id} already returned for this call.`,
                });
              }

              const result = search
                ? {
                    search: {
                      ...search,
                      evidence: yield* checkEvidence(seal, search.evidence),
                    },
                  }
                : {};

              const record = Investigation.make({
                at,
                by,
                call,
                id,
                revision: entry.revision,
                seal: seal.id,
                version: 1,
                ...result,
              });

              updated.set(entry, entry.investigated(record));
            }

            return {
              ledger: current.withEntries(
                current.entries.map((e) => updated.get(e) ?? e)
              ),
              out: yield* withBudgetFooter(
                seal,
                `Recorded ${updated.size} returns. These entries remain open.`,
                by
              ),
            };
          })
      );
    },
    input: ReturnInputSchema,
    name: "directorate_ledger_return",
  });
};
