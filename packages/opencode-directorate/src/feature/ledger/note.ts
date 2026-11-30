import { DateTime, Effect, Schema } from "effect";

import { actor, str } from "../../platform/platform.ts";
import { sealIdOf } from "../../records/records.ts";
import { Sessions, done, ToolCall } from "../../seal/seal.ts";
import { Auditor, Liaison, Seat } from "../agents/agent.ts";
import { failedAuditorQuestions, questionText } from "../dispatch/lifecycle.ts";
import { isAnswered, Note, NoteKindSchema } from "./entry.ts";
import type { DefineLedgerTool } from "./tools.ts";

/** A note the caller may not record: an answered question only the Liaison records, for a question a failed Auditor asked. */
class NoteRefused extends Schema.TaggedError<
  NoteRefused,
  { readonly brand: unique symbol }
>()("NoteRefused", { message: Schema.String }) {}

export const registerLedgerNote = (tool: DefineLedgerTool) =>
  tool({
    description: `Record a coverage limit, an unanswered question (such as an Auditor that failed twice, or a candidate you could not anchor), or an assumption. Limits and unanswered questions render under Outside Containment (Not Reviewed); unanswered questions make the report partial. ${Liaison.id} only: kind answered, with text = a failed Auditor's question: line verbatim, records that you answered it yourself, so it no longer counts as unanswered.`,
    *execute(input, c, name) {
      const by = actor(c);

      return yield* (yield* Sessions).mutate(
        yield* sealIdOf(input.seal, "door"),
        ToolCall.make({ actor: by, tool: name }),
        (review) =>
          Effect.gen(function* execute() {
            const { seal } = review;
            const ledger = yield* review.ledger;
            let { text } = input;

            if (isAnswered(input.kind)) {
              if (by.role !== Liaison) {
                return yield* new NoteRefused({
                  message: `Only ${Liaison.id} records an answered question.`,
                });
              }

              text = questionText(input.text);

              const failed = failedAuditorQuestions(seal, ledger);

              if (!failed.includes(text)) {
                return yield* new NoteRefused({
                  message: failed.length
                    ? `No failed Auditor asked "${text}". Pass one of these question lines verbatim: ${failed.map((q) => `"${q}"`).join("; ")}.`
                    : "No failed Auditor question is unanswered.",
                });
              }
            }

            return {
              ledger: ledger.noted(
                Note.make({
                  at: yield* DateTime.now,
                  by,
                  kind: input.kind,
                  text,
                })
              ),
              out: yield* done(seal, `Noted (${input.kind}).`, by),
            };
          })
      );
    },
    input: Schema.Struct({ kind: NoteKindSchema, seal: str, text: str }),
    lockdown: [Liaison, Auditor, Seat],
    name: "directorate_note",
  });
