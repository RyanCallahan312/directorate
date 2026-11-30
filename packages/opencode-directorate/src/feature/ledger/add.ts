import type { Tool } from "@opencode/schema/tool";
import { DateTime, Effect, Schema } from "effect";

import {
  actor,
  optional,
  positiveInt,
  str,
  strArr,
} from "../../platform/platform.ts";
import { sealIdOf } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import { SideSchema } from "../../seal/region.ts";
import {
  RepoPath,
  Sessions,
  checkEvidence,
  checkQuote,
  done,
  ToolCall,
} from "../../seal/seal.ts";
import { Auditor, Seat } from "../agents/agent.ts";
import { nearby } from "./decide.ts";
import { Entry, KindSchema, LensSchema, SeveritySchema } from "./entry.ts";
import type { DefineLedgerTool } from "./tools.ts";

/** A candidate the dossier does not take: a disabled lens, or an anchor or quote that does not tie to the sealed code. */
class EntryRejected extends Schema.TaggedError<
  EntryRejected,
  { readonly brand: unique symbol }
>()("EntryRejected", { reason: Schema.String }) {
  override get message() {
    return `Rejected: ${this.reason}`;
  }
}

const AddInput = Schema.Struct({
  brief: optional(
    str.annotate({
      description:
        "Optional technical brief: affected sites, required outcome, approach, open questions.",
    })
  ),
  consequence: str.annotate({
    description:
      "What goes wrong, for whom (or, for quality, the concrete benefit and tradeoff).",
  }),
  evidence: strArr
    .check(
      Schema.isMinLength(1, {
        message:
          "Rejected: add at least one evidence ref (path:line), such as the caller or guard you checked.",
      })
    )
    .annotate({
      description:
        'The deciding lines and the guards you checked. Each item is only a bare ref: path:line, path:start-end, or a URL. No side marker such as (old) (both sides are checked), and no prose or "none: searched …" (say what a search found in trigger or brief).',
    }),
  fix: optional(
    str.annotate({
      description:
        "Smallest safe correction plus the test scenario that would catch it.",
    })
  ),
  kind: KindSchema,
  lens: LensSchema,
  line: positiveInt,
  path: RepoPath,
  quote: str.annotate({
    description: "Exact code at the anchor: at least one full line.",
  }),
  seal: str,
  severity: SeveritySchema,
  side: optional(
    SideSchema.annotate({
      description: "old = base side, for removed code",
    })
  ),
  title: str.annotate({ description: "One line: what is wrong." }),
  trigger: str.annotate({
    description:
      "Concrete input, state, timing, or actor that makes it happen.",
  }),
});

const candidateAnchor = Effect.fnUntraced(function* candidateAnchor(
  seal: Seal,
  input: typeof AddInput.Type
) {
  if (seal.lensesOff?.includes(input.lens)) {
    return yield* new EntryRejected({
      reason: `the ${input.lens} lens is disabled for this review (directorate.json). File it under the lens it also fits, or leave it.`,
    });
  }

  const raw = {
    endLine: input.line,
    line: input.line,
    path: input.path,
    side: input.side ?? "new",
  };

  return yield* checkQuote(seal, raw, input.quote).pipe(
    Effect.mapError((e) => new EntryRejected({ reason: e.message }))
  );
});

const executeLedgerAdd = function* executeLedgerAdd(
  input: typeof AddInput.Type,
  c: Tool.Context,
  name: string
) {
  const by = actor(c);

  return yield* (yield* Sessions).mutate(
    yield* sealIdOf(input.seal, "door"),
    ToolCall.make({ actor: by, tool: name }),
    (review) =>
      Effect.gen(function* execute() {
        const { seal } = review;

        const anchor = yield* candidateAnchor(seal, input);

        const evidence = yield* checkEvidence(seal, input.evidence);
        const ledger = yield* review.ledger;
        // Seats operate under memetic isolation: never reveal other entries' titles or ids.
        const near = by.role === Seat ? [] : nearby(ledger, anchor);

        const entry = Entry.make({
          anchor,
          brief: input.brief,
          consequence: input.consequence,
          createdAt: yield* DateTime.now,
          evidence,
          fix: input.fix,
          id: ledger.nextEntryId,
          kind: input.kind,
          lens: input.lens,
          quote: input.quote,
          raisedBy: by,
          severity: input.severity,
          status: "open",
          title: input.title,
          trigger: input.trigger,
          verdicts: [],
        });

        const moved =
          anchor.line === input.line
            ? ""
            : ` Anchor moved to line ${anchor.line}, where the quote is.`;

        return {
          ledger: ledger.filed(entry),
          out: yield* done(
            seal,
            `Recorded ${entry.id} (open).${moved}${near.length ? ` Nearby entries: ${near.map((e) => `${e.id} "${e.title}" (${e.status})`).join("; ")}. If it is the same root cause, say so in your handoff.` : ""}`,
            by
          ),
        };
      })
  );
};

export const registerLedgerAdd = (tool: DefineLedgerTool) =>
  tool({
    description:
      "File a candidate finding to the dossier the moment you find it. The quote must contain at least one complete line (8+ non-space characters) of the code at the anchor on the sealed side; the anchor snaps to the nearest place it is. Evidence is path:line refs you read. Entries stay unverified until a different session clears them.",
    execute: executeLedgerAdd,
    input: AddInput,
    lockdown: [Auditor, Seat],
    name: "directorate_ledger_add",
  });
