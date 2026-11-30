import type { Tool } from "@opencode/schema/tool";
import { DateTime, Effect, Option, Schema } from "effect";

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
import { Compliance, Liaison } from "../agents/agent.ts";
import { adjudicateVerdict, VerdictRefused } from "./decide.ts";
import {
  asEntryId,
  isConfirming,
  SeveritySchema,
  Verdict,
  VerdictKindSchema,
} from "./entry.ts";
import type { Entry, Ledger } from "./entry.ts";
import type { DefineLedgerTool } from "./tools.ts";

/** No entry by that id in the dossier. */
class NoEntry extends Schema.TaggedError<
  NoEntry,
  { readonly brand: unique symbol }
>()("NoEntry", { id: Schema.String }) {
  override get message() {
    return `No entry ${this.id}.`;
  }
}

/** The entry a tool input names: the one place its id becomes an EntryId. A malformed id is no entry. */
const entryOf = (ledger: Ledger, id: string) =>
  Effect.fromOption(
    Option.flatMap(asEntryId(id), (entryId) =>
      Option.fromUndefinedOr(ledger.entryById(entryId))
    )
  ).pipe(Effect.mapError(() => new NoEntry({ id })));

const VerdictInput = Schema.Struct({
  evidence: strArr.annotate({
    description:
      'The deciding lines (or counterevidence). Each item is only a bare ref: path:line, path:start-end, or a URL. No side marker such as (old) (both sides are checked), and no prose or "none: searched …" (put those in rationale).',
  }),
  id: str,
  line: optional(positiveInt),
  of: optional(
    str.annotate({ description: "For duplicate: the entry id it repeats." })
  ),
  path: optional(RepoPath),
  quote: optional(str),
  rationale: str,
  seal: str,
  severity: optional(
    SeveritySchema.annotate({
      description: "Verified severity when confirming (Compliance).",
    })
  ),
  side: optional(SideSchema),
  verdict: VerdictKindSchema,
});

const confirmationAnchor = Effect.fnUntraced(function* confirmationAnchor(
  seal: Seal,
  entry: Entry,
  input: typeof VerdictInput.Type
) {
  // A confirmation pins the entry to the sealed code, re-anchored if the verdict names a new place.
  const want =
    input.path || input.line || input.side
      ? {
          endLine: input.line ?? entry.anchor.endLine,
          line: input.line ?? entry.anchor.line,
          path: input.path ?? entry.anchor.path,
          side: input.side ?? entry.anchor.side,
        }
      : entry.anchor;

  const quote = input.quote ?? entry.quote;

  return isConfirming(input.verdict)
    ? {
        anchor: yield* checkQuote(seal, want, quote).pipe(
          Effect.mapError(
            (e) =>
              new VerdictRefused({
                message: `Cannot confirm: the anchor does not match the sealed code (${e.message}). Re-anchor with path/line/quote, or refute.`,
              })
          )
        ),
        quote,
      }
    : undefined;
});

const executeLedgerVerdict = function* executeLedgerVerdict(
  input: typeof VerdictInput.Type,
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
        const ledger = yield* review.ledger;
        const entry = yield* entryOf(ledger, input.id);
        // A malformed id names no entry, so a duplicate of it has no target.
        const of = Option.getOrUndefined(asEntryId(input.of));

        yield* Effect.fromResult(
          adjudicateVerdict(
            entry,
            by,
            {
              evidence: input.evidence,
              of,
              severity: input.severity,
              verdict: input.verdict,
            },
            ledger
          )
        );

        const evidence = yield* checkEvidence(seal, input.evidence);

        const anchored = yield* confirmationAnchor(seal, entry, input);

        const verdict = Verdict.make({
          at: yield* DateTime.now,
          by,
          evidence,
          of,
          rationale: input.rationale,
          severity: isConfirming(input.verdict)
            ? (input.severity ?? entry.activeSeverity)
            : undefined,
          verdict: input.verdict,
        });

        const { ledger: next, reopened } = ledger.recordDecision(
          entry.decided(verdict, anchored)
        );

        return {
          ledger: next,
          out: yield* done(
            seal,
            `${entry.id} → ${input.verdict}.${reopened.length ? ` Reopened its duplicates: ${reopened.join(" ")}.` : ""} ${next.unresolvedEntries().length} entries still unresolved.`,
            by
          ),
        };
      })
  );
};

export const registerLedgerVerdict = (tool: DefineLedgerTool) =>
  tool({
    description: `Decide a dossier (ledger) entry: confirmed (you retraced trigger → path → consequence; evidence = deciding lines), refuted (evidence = counterevidence), duplicate (of an open or confirmed entry), or, in a re-check, resolved (a finding carried from the earlier review no longer holds; evidence = the lines that fix it). ${Liaison.id} decides only minor entries raised by others and may withdraw its own open entries; ${Compliance.id} decides everything else, including every carried verified finding, and may re-decide. Refuting or resolving an entry reopens its duplicates. Pass path/line/quote (and side) to re-anchor a reopened entry.`,
    execute: executeLedgerVerdict,
    input: VerdictInput,
    lockdown: [Compliance],
    name: "directorate_ledger_verdict",
  });
