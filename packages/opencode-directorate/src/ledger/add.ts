import type { Tool } from "@opencode/schema/tool";
import { DateTime, Effect, Option, Result, Schema } from "effect";

import { Auditor, SeatAgent } from "#agents/agent.ts";
import { outstandingDispatches } from "#dispatch/run.ts";
import { nearby } from "#ledger/decide.ts";
import {
  BlastRadiusSchema,
  Entry,
  ImpactClassSchema,
  KindSchema,
  isMinor,
  LensSchema,
  RiskCard,
  SeveritySchema,
  TriggerRealismSchema,
} from "#ledger/entry.ts";
import { streamedLead } from "#ledger/leads.ts";
import {
  admitCandidate,
  GateDecisionSchema,
  riskGate,
  streamsToCompliance,
} from "#ledger/risk-gate.ts";
import type { DefineLedgerTool } from "#ledger/tools.ts";
import {
  actorFromToolContext,
  optional,
  positiveInt,
  str,
  strArr,
} from "#platform/platform.ts";
import { sealIdOf } from "#records/records.ts";
import { isIterate } from "#review/request.ts";
import type { Seal } from "#seal/record.ts";
import { SideSchema } from "#seal/region.ts";
import {
  RepoPath,
  ReviewDoor,
  checkEvidence,
  checkQuote,
  withBudgetFooter,
  ToolCall,
} from "#seal/seal.ts";

export class EntryRejected extends Schema.TaggedError<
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
  blast_radius: optional(
    BlastRadiusSchema.annotate({
      description:
        "Risk card: how far the consequence reaches (one function, its module, or across a contract or trust boundary).",
    })
  ),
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
  impact: optional(
    ImpactClassSchema.annotate({
      description:
        "Risk card: broken-today (wrong behavior on the sealed code), regression-risk (correct today, a plausible change breaks it), or maintainability (shape only). Pass with trigger_realism and blast_radius.",
    })
  ),
  kind: KindSchema,
  lens: LensSchema,
  line: positiveInt,
  path: RepoPath,
  root_cause: optional(
    str.annotate({
      description:
        "Risk card: the root cause in a few words. Candidates with the same file, anchor, and root cause merge before Compliance.",
    })
  ),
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
  trigger_realism: optional(
    TriggerRealismSchema.annotate({
      description:
        "Risk card: proven-caller (a caller on the sealed code reaches it), boundary-input (input at a trust boundary), or hypothetical.",
    })
  ),
});

const isDropped = GateDecisionSchema.isAnyOf(["Drop"]);

/** A gate decision that records the candidate: any but Drop. */
const AdmittedSchema = Schema.Union([
  GateDecisionSchema.cases.Advise,
  GateDecisionSchema.cases.Merge,
  GateDecisionSchema.cases.Verify,
]).pipe(Schema.toTaggedUnion("_tag"));

type RiskCardInput = Pick<
  typeof AddInput.Type,
  "blast_radius" | "impact" | "root_cause" | "trigger_realism"
>;

/**
 * The risk card a candidate's input carries: none when it passes no card field, else a card with impact,
 * trigger_realism, and blast_radius together. A root_cause alone is a card missing those three.
 */
export const riskCardOf = ({
  blast_radius,
  impact,
  root_cause,
  trigger_realism,
}: RiskCardInput) => {
  if (impact && trigger_realism && blast_radius) {
    return Result.succeed(
      Option.some(
        RiskCard.make({
          blastRadius: blast_radius,
          impact,
          rootCause: root_cause,
          triggerRealism: trigger_realism,
        })
      )
    );
  }

  if (impact || trigger_realism || blast_radius) {
    return Result.fail(
      new EntryRejected({
        reason:
          "a risk card needs impact, trigger_realism, and blast_radius together; pass all three or none.",
      })
    );
  }

  return root_cause === undefined
    ? Result.succeed(Option.none<RiskCard>())
    : Result.fail(
        new EntryRejected({
          reason:
            "root_cause belongs to a risk card: pass it with impact, trigger_realism, and blast_radius, or leave it out.",
        })
      );
};

/** What recording `entry` under `decision` tells its author, and the streamed leads it leaves, if it streams. */
export const admission = (
  seal: Seal,
  entry: Entry,
  decision: typeof AdmittedSchema.Type
) =>
  AdmittedSchema.match(decision, {
    Advise: ({ reason }) => ({
      leads: Option.none<ReturnType<typeof streamedLead>>(),
      receipt: `Recorded ${entry.id} (open, advisory: ${reason}). It renders as an Advisory Note and needs no Compliance decision.`,
    }),
    Merge: ({ of }) => ({
      leads: Option.none<ReturnType<typeof streamedLead>>(),
      receipt: `Recorded ${entry.id} as a duplicate of ${of} (same file, anchor, and root cause); deciding ${of} decides it.`,
    }),
    Verify: () =>
      streamsToCompliance(seal.mode, entry, decision)
        ? {
            leads: Option.some(streamedLead(seal, entry.id)),
            receipt: `Recorded ${entry.id} (open). Streamed to Compliance as a broken-today lead: it is verified while you keep investigating.`,
          }
        : {
            leads:
              !isIterate(seal.mode) &&
              !isMinor(entry.activeSeverity) &&
              outstandingDispatches(seal).length
                ? Option.some(streamedLead(seal, entry.id))
                : Option.none<ReturnType<typeof streamedLead>>(),
            receipt: `Recorded ${entry.id} (open).`,
          },
  });

const candidateAnchor = Effect.fnUntraced(function* candidateAnchor(
  seal: Seal,
  input: typeof AddInput.Type
) {
  if (seal.lensesOff?.includes(input.lens) === true) {
    return yield* new EntryRejected({
      reason: `the ${input.lens} lens is disabled for this review (directorate.jsonc). File it under the lens it also fits, or leave it.`,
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
  const by = actorFromToolContext(c);

  return yield* (yield* ReviewDoor).mutate(
    yield* sealIdOf(input.seal, "door"),
    ToolCall.make({ actor: by, tool: name }),
    (review) =>
      Effect.gen(function* execute() {
        const { seal } = review;

        const verifiedAnchor = yield* candidateAnchor(seal, input);

        const risk = Option.getOrUndefined(
          yield* Effect.fromResult(riskCardOf(input))
        );

        const evidence = yield* checkEvidence(seal, input.evidence);
        const ledger = yield* review.ledger;

        const near =
          by.role === SeatAgent ? [] : nearby(ledger, verifiedAnchor);

        const entry = Entry.make({
          anchor: verifiedAnchor,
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
          risk,
          severity: input.severity,
          status: "open",
          title: input.title,
          trigger: input.trigger,
          verdicts: [],
        });

        const decision = riskGate(seal.mode, ledger, entry);

        if (isDropped(decision)) {
          return yield* new EntryRejected({
            reason: `${decision.reason}. Not recorded: returning none is the expected baseline when no claim meets the mode's risk bar.`,
          });
        }

        const { leads, receipt } = admission(seal, entry, decision);

        const moved =
          verifiedAnchor.line === input.line
            ? ""
            : ` Anchor moved to line ${verifiedAnchor.line}, where the quote is.`;

        return {
          ledger: admitCandidate(ledger, entry, decision),
          ...Option.match(leads, {
            onNone: () => ({}),
            onSome: (streamed) => ({ seal: seal.withLeads(streamed) }),
          }),
          out: yield* withBudgetFooter(
            seal,
            `${receipt}${moved}${near.length ? ` Nearby entries: ${near.map((e) => `${e.id} "${e.title}" (${e.status})`).join("; ")}. If it is the same root cause, say so in your handoff.` : ""}`,
            by
          ),
        };
      })
  );
};

export const registerLedgerAdd = (tool: DefineLedgerTool) => {
  tool({
    description:
      "File a candidate finding to the dossier the moment you find it. The quote must contain at least one complete line (8+ non-space characters) of the code at the anchor on the sealed side; the anchor snaps to the nearest place it is. Evidence is path:line refs you read. Entries stay unverified until a different session clears them.",
    execute: executeLedgerAdd,
    input: AddInput,
    lockdown: [Auditor, SeatAgent],
    name: "directorate_ledger_add",
  });
};
