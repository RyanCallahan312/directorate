import { DateTime, Effect, Schema } from "effect";

import { actorFromToolContext, optional, str } from "#platform/platform.ts";
import type { DefineTool } from "#platform/platform.ts";
import { sealIdOf } from "#records/records.ts";
import { bindings } from "#review/binding.ts";
import type { Abandon } from "#review/binding/effects.ts";
import { SealInputSchema } from "#review/binding/protocol.ts";
import {
  amendBrief,
  briefBlock,
  StatedIntentSchema,
  statedBrief,
} from "#review/brief.ts";
import { InvalidRequest } from "#review/request.ts";
import { ReviewDoor, ToolCall, withBudgetFooter } from "#seal/seal.ts";

const RECHECK_DISALLOWED_OPTIONS = [
  "scope",
  "paths",
  "exclude",
  "includeUntracked",
  "mode",
  "profile",
  "panel",
  "panel_models",
  "repo",
] as const;

const invalidSealRequest = (
  input: typeof SealInputSchema.Type
): InvalidRequest | undefined => {
  if (input.mode && input.profile !== undefined) {
    return new InvalidRequest({
      message: "Pass profile or the legacy mode, not both.",
    });
  }

  if (input.scope !== undefined && input.scope !== "" && input.target) {
    return new InvalidRequest({
      message: "Pass either scope or target, not both.",
    });
  }

  if (
    input.recheck !== undefined &&
    input.recheck !== "" &&
    RECHECK_DISALLOWED_OPTIONS.some((key) => input[key] !== undefined)
  ) {
    return new InvalidRequest({
      message:
        "A re-check reuses the earlier review's mode and frozen profile, without a panel, and its target unless you pass target to advance it. Pass recheck with only target, budget_minutes, question, intent, or abandon.",
    });
  }

  return undefined;
};

class IntentFrozen extends Schema.TaggedError<
  IntentFrozen,
  { readonly brand: unique symbol }
>()("IntentFrozen", { message: Schema.String }) {}

const IntentInputSchema = Schema.Struct({
  answer: optional(
    StatedIntentSchema.mapFields((fields) => ({
      exclusions: fields.exclusions,
      expected_target: fields.expected_target,
      goal: fields.goal,
      in_scope: fields.in_scope,
      risk_appetite: fields.risk_appetite,
    })).annotate({
      description:
        "Only the fields the requester corrected, in their words; each replaces the recorded one. Omit to confirm the brief as it stands.",
    })
  ),
  seal: str,
});

const intentTool = (tool: DefineTool<ReviewDoor>) => {
  tool({
    description:
      "Confirm the intent brief after the intent check paused the review: pass the requester's answer to the conflicts it listed. Allowed once, only while paused; Auditor, Seat, and Compliance dispatches open once it is confirmed.",
    *execute(input, c, name) {
      const actor = actorFromToolContext(c);

      return yield* (yield* ReviewDoor).mutate(
        yield* sealIdOf(input.seal, "door"),
        ToolCall.make({ actor, callers: "owner", tool: name }),
        ({ seal }) =>
          Effect.gen(function* confirm() {
            const gate = seal.intentGate;

            if (!(gate?.awaiting === true)) {
              return yield* new IntentFrozen({
                message: `The intent brief of ${seal.id} is frozen: the intent check is not waiting for confirmation.`,
              });
            }

            const { answer } = input;
            let { brief } = seal;

            if (answer) {
              brief = brief ? amendBrief(brief, answer) : statedBrief(answer);
            }

            const next = seal.withIntent({
              brief,
              intentGate: gate.confirmed(yield* DateTime.now),
            });

            return {
              out: yield* withBudgetFooter(
                next,
                brief
                  ? `Intent confirmed; dispatches are open. The Directorate delivers this brief to every Auditor, Seat, and Compliance worker:\n\n${briefBlock(brief)}`
                  : "Intent confirmed; dispatches are open. No intent was stated, so assignments carry no brief.",
                actor
              ),
              seal: next,
            };
          })
      );
    },
    input: IntentInputSchema,
    name: "directorate_intent",
  });
};

export const reviewTools = Effect.fnUntraced(function* reviewTools(
  abandon: Abandon
) {
  const sessionBindings = yield* bindings(abandon);

  const tools = (tool: DefineTool<ReviewDoor>) => {
    tool({
      description:
        "Start a Directorate review: freeze the selected profile, pin the target in containment and start the time budget. Pass scope or a specific target, not both. Omit both to use the configured default scope (branch if unset). Scopes: staged (HEAD to index), unstaged (index to tracked working tree), local (all uncommitted), committed (branch commits only), branch (committed plus local), repository (whole files), or configured name. Apply paths/exclude to any scope or target. Targets: auto (branch), local, staged, unstaged, commit, range (merge base; base may be @default), compare (exact base to head), pr, paths (whole files at head or working tree), since (earlier seal to working tree, fresh review). Returns the seal id every other directorate_* tool needs. panel convenes independent whole-change reviews by several models (Directorate Seats), combined in one Directive.",
      *execute(input, c) {
        const invalid = invalidSealRequest(input);

        if (invalid) {
          return yield* invalid;
        }

        return {
          content: yield* sessionBindings.start(actorFromToolContext(c), input),
        };
      },
      input: SealInputSchema,
      name: "directorate_seal",
    });

    intentTool(tool);
  };

  return { tools };
});
