import { DateTime, Option, Schema } from "effect";

import { Compliance, Liaison } from "#agents/agent.ts";
import { EntryStatusSchema } from "#ledger/entry.ts";
import { ledgerShown, sealIndex } from "#ledger/show.ts";
import type { DefineLedgerTool } from "#ledger/tools.ts";
import {
  actorFromToolContext,
  GitCommands,
  Host,
  optional,
  str,
  strArr,
} from "#platform/platform.ts";
import { RecordDiscovery, Records, sealIdOf } from "#records/records.ts";
import { ReviewDoor, SessionRouting, withBudgetFooter } from "#seal/seal.ts";

export const registerLedgerList = (tool: DefineLedgerTool) => {
  tool({
    description:
      "Show dossier (ledger) entries (optionally by status or ids; brief = one line each), with the seal's SHAs, coverage, and budget. Without a seal, lists recent seals for this repository and their status (reported, abandoned, open, expired, or interrupted), so you can inspect evidence or start a re-check.",
    *execute(input, c) {
      const store = yield* Records;

      if (!(input.seal !== undefined && input.seal !== "")) {
        const dir =
          (yield* (yield* SessionRouting).directory(c.sessionID)) ??
          (yield* Host).location.directory;

        const repo = yield* (yield* GitCommands).rootOption(dir);

        return {
          content: sealIndex(
            Option.isSome(repo)
              ? yield* (yield* RecordDiscovery).list({ repo: repo.value })
              : [],
            yield* DateTime.now
          ),
        };
      }

      const seal = yield* (yield* ReviewDoor).sealFor(
        c.sessionID,
        yield* sealIdOf(input.seal, "lookup")
      );

      const ledger = yield* store.loadLedger(seal.id);

      const pick = ledger.entries.filter(
        (e) =>
          (!input.status || e.status === input.status) &&
          (!(input.ids !== undefined && input.ids.length > 0) ||
            input.ids.includes(e.id))
      );

      return yield* withBudgetFooter(
        seal,
        ledgerShown(seal, ledger, {
          brief: input.brief ?? false,
          now: yield* DateTime.now,
          picked: pick,
        }),
        actorFromToolContext(c)
      );
    },
    input: Schema.Struct({
      brief: optional(Schema.Boolean),
      ids: optional(strArr),
      seal: optional(str),
      status: optional(EntryStatusSchema),
    }),
    lockdown: [Liaison, Compliance],
    name: "directorate_ledger_list",
  });
};
