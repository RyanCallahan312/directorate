import { Option, Schema } from "effect";

import {
  actor,
  Git,
  Host,
  optional,
  str,
  strArr,
} from "../../platform/platform.ts";
import { Records, sealIdOf } from "../../records/records.ts";
import { Sessions, done } from "../../seal/seal.ts";
import { Compliance, Liaison } from "../agents/agent.ts";
import { EntryStatusSchema } from "./entry.ts";
import { ledgerShown, sealIndex } from "./show.ts";
import type { DefineLedgerTool } from "./tools.ts";

export const registerLedgerList = (tool: DefineLedgerTool) =>
  tool({
    description:
      "Show dossier (ledger) entries (optionally by status or ids; brief = one line each), with the seal's SHAs, coverage, and budget. Without a seal, lists recent seals for this repository so an interrupted review can be resumed (directorate_seal resume) or reported.",
    *execute(input, c) {
      const store = yield* Records;
      const sessions = yield* Sessions;

      if (!input.seal) {
        const dir =
          (yield* sessions.directory(c.sessionID)) ??
          (yield* Host).location.directory;

        // Not a repository: no seals. Any other git failure fails the tool rather than claiming there are none.
        const repo = yield* (yield* Git).rootOption(dir);

        return {
          content: sealIndex(
            Option.isSome(repo) ? yield* store.list({ repo: repo.value }) : []
          ),
        };
      }

      const seal = yield* sessions.sealFor(
        c.sessionID,
        yield* sealIdOf(input.seal, "lookup")
      );

      const ledger = yield* store.loadLedger(seal.id);

      const pick = ledger.entries.filter(
        (e) =>
          (!input.status || e.status === input.status) &&
          (!input.ids?.length || input.ids.includes(e.id))
      );

      return yield* done(
        seal,
        ledgerShown(seal, ledger, pick, input.brief ?? false),
        actor(c)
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
