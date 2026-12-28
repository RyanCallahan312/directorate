import { DateTime, Effect, Schema } from "effect";

import {
  actorFromToolContext,
  GitHistory,
  optional,
  str,
} from "#platform/platform.ts";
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
import type { ReviewProposal } from "#review/brief.ts";
import { InvalidRequest } from "#review/request.ts";
import { Window } from "#review/window.ts";
import type { Seal } from "#seal/record.ts";
import {
  currentFingerprint,
  resolveEnds,
  ReviewDoor,
  ToolCall,
  withBudgetFooter,
} from "#seal/seal.ts";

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
        "A re-check reuses the earlier review's mode and frozen profile, without a panel, and its target unless you pass target to advance it. Pass recheck with only target, budget_minutes, question, intent, plan, or abandon.",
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

const stillSelected = Effect.fnUntraced(function* stillSelected(
  seal: Seal,
  proposal: ReviewProposal
) {
  const observed = yield* currentFingerprint(seal);

  if (
    observed.unfetched !== undefined ||
    observed.fingerprint !== seal.fingerprint
  ) {
    return false;
  }

  // Why: a worktree re-check without an explicit target compares against the original base even on a now-clean branch.
  if (proposal.inheritedBase) {
    return (yield* (yield* GitHistory).head(seal.repo)) === seal.headSha;
  }

  const ends =
    seal.pinsCommit && proposal.requestedRef === undefined
      ? observed
      : yield* resolveEnds(seal.repo, proposal.selection(seal.target));

  return ends.headSha === seal.headSha && ends.baseSha === seal.baseSha;
});

const validatePlan = Effect.fnUntraced(function* validatePlan(
  seal: Seal,
  proposal: ReviewProposal
) {
  if (DateTime.isGreaterThanOrEqualTo(yield* DateTime.now, seal.deadline)) {
    return yield* new IntentFrozen({
      message: "This plan expired. Seal again with abandon:true.",
    });
  }

  const selected = yield* stillSelected(seal, proposal).pipe(
    Effect.timeout("20 seconds"),
    Effect.mapError(
      (error) =>
        new IntentFrozen({
          message: `Cannot verify this plan: ${error.message}. Seal again with abandon:true.`,
        })
    )
  );

  if (!selected) {
    return yield* new IntentFrozen({
      message:
        "The planned target moved. Seal again with abandon:true and confirm the new inventory.",
    });
  }

  const now = yield* DateTime.now;

  if (DateTime.isGreaterThanOrEqualTo(now, seal.deadline)) {
    return yield* new IntentFrozen({
      message: "This plan expired. Seal again with abandon:true.",
    });
  }

  return now;
});

type IntentTools = DefineTool<
  ReviewDoor | Effect.Services<ReturnType<typeof validatePlan>>
>;

const intentTool = (tool: IntentTools) => {
  tool({
    description:
      "Confirm the plan before expiry. Rechecks the target and starts the execution budget: pass the requester's answer to the conflicts it listed. Allowed once, only while paused; Auditor, Seat, and Compliance dispatches open once it is confirmed.",
    *execute(input, c, name) {
      const actor = actorFromToolContext(c);

      return yield* (yield* ReviewDoor).mutate(
        yield* sealIdOf(input.seal, "door"),
        ToolCall.make({
          actor,
          callers: "owner",
          lockdown: "exempt",
          tool: name,
        }),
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

            const at = gate.proposal
              ? yield* validatePlan(seal, gate.proposal)
              : yield* DateTime.now;

            const confirmed = seal.withIntent({
              brief,
              intentGate: gate.confirmed(at),
            });

            const next = gate.proposal
              ? confirmed.withWindow(Window.open(at, seal.budgetMinutes))
              : confirmed;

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

  const tools = (tool: IntentTools) => {
    tool({
      description:
        "Start a Directorate review: freeze the selected profile, pin the target and return the scope plan. plan:true or a scope conflict reserves the execution budget until confirmation. Pass scope or a specific target, not both. Omit both to use the configured default scope (branch if unset). Scopes: staged (HEAD to index), unstaged (index to tracked working tree), local (all uncommitted), committed (branch commits only), branch (committed plus local), repository (whole files), or configured name. Apply paths/exclude to any scope or target. Targets: auto (branch), local, staged, unstaged, commit, range (merge base; base may be @default), compare (exact base to head), pr, paths (whole files at head or working tree), since (earlier seal to working tree, fresh review). Returns the seal id every other directorate_* tool needs. panel convenes independent whole-change reviews by several models (Directorate Seats), combined in one Directive.",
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
