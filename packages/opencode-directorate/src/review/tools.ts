import { Effect } from "effect";

import { actorFromToolContext } from "#platform/platform.ts";
import type { DefineTool } from "#platform/platform.ts";
import { bindings } from "#review/binding.ts";
import type { Abandon } from "#review/binding/effects.ts";
import { SealInputSchema } from "#review/binding/protocol.ts";
import { InvalidRequest } from "#review/request.ts";

const RECHECK_DISALLOWED_OPTIONS = [
  "scope",
  "mode",
  "panel",
  "panel_models",
  "repo",
] as const;

const invalidSealRequest = (input: typeof SealInputSchema.Type) => {
  if (input.scope && input.target) {
    return new InvalidRequest({
      message: "Pass either scope or target, not both.",
    });
  }

  if (
    input.recheck &&
    RECHECK_DISALLOWED_OPTIONS.some((key) => input[key] !== undefined)
  ) {
    return new InvalidRequest({
      message:
        "A re-check reuses the earlier review's mode, without a panel, and its target unless you pass target to advance it. Pass recheck with only target, budget_minutes, question, or abandon.",
    });
  }
};

export const reviewTools = Effect.fnUntraced(function* reviewTools(
  abandon: Abandon
) {
  const sessionBindings = yield* bindings(abandon);

  const tools = (tool: DefineTool<never>) => {
    tool({
      description:
        "Start a Directorate review: pin the target in containment and start the time budget. Pass scope or a specific target, not both. Omit both to use the configured default scope (branch if unset). target.kind auto = local changes plus any commits on this branch beyond the default branch. Also: local, commit, range (base may be @default), pr, paths (no paths = whole repository). Returns the seal id every other directorate_* tool needs. panel convenes independent whole-change reviews by several models (Directorate Seats), combined in one Directive.",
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
  };

  return { tools };
});
