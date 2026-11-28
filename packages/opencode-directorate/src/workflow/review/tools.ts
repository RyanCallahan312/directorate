// Opening and refreshing a review: directorate_seal (started fresh, resumed from another session, a re-check, or restarted
// by abandoning, each taken on by the session's Binding) and directorate_refresh, and what each tells the Liaison.
import { Effect, Schema } from "effect";

import { actor, str } from "../../platform/platform.ts";
import type { DefineTool } from "../../platform/platform.ts";
import { sealIdOf } from "../../records/records.ts";
import { done, Sessions, ToolCall } from "../../seal/seal.ts";
import { bindings, SealInputSchema } from "./binding.ts";
import type { AutoReporter, Sealed } from "./binding.ts";
import { refreshSeal, ReviewConflict } from "./lifecycle.ts";
import { InvalidRequest } from "./request.ts";

export type { AutoReporter } from "./binding.ts";

/** directorate_seal options a re-check takes from the review it follows, so a caller may not pass them. */
const RECHECK_FIXED = [
  "resume",
  "ship",
  "scope",
  "target",
  "mode",
  "panel",
  "panel_models",
  "repo",
] as const;

type SealServices = Effect.Services<ReturnType<typeof refreshSeal>>;

/**
 * directorate_seal and directorate_refresh, and `recover`, which repairs the pending-binding intents a crash left (the
 * Station's boot scan runs it). `sealed` hands each new seal to the ship loop, which may own it.
 */
export const reviewTools = Effect.fnUntraced(function* reviewTools(
  autoReport: AutoReporter,
  sealed: Sealed
) {
  const sessions = yield* Sessions;

  /** One change at a time per session, so two starts can't both find no active seal and each seal one. */
  const binding = yield* bindings(autoReport, sealed);

  const tools = (tool: DefineTool<SealServices>) => {
    // Sealed: one review per session, started fresh, resumed from another session, or restarted by abandoning.
    tool({
      description:
        "Start a Directorate review: pin the target in containment and start the time budget. Pass scope or a specific target, not both. Omit both to use the configured default scope (branch if unset). target.kind auto = local changes plus any commits on this branch beyond the default branch. Also: local, commit, range (base may be @default), pr, paths (no paths = whole repository). Returns the seal id every other directorate_* tool needs. resume takes over an interrupted review. panel convenes independent whole-change reviews by several models (Directorate Seats), combined in one Directive.",
      *execute(input, c) {
        if (!input.resume && input.scope && input.target) {
          return yield* new InvalidRequest({
            message: "Pass either scope or target, not both.",
          });
        }

        if (
          input.recheck &&
          RECHECK_FIXED.some((key) => input[key] !== undefined)
        ) {
          return yield* new InvalidRequest({
            message:
              "A re-check reuses the earlier review's target and mode, without a panel. Pass recheck with only budget_minutes, question, or abandon.",
          });
        }

        return { content: yield* binding.start(actor(c), input) };
      },
      input: SealInputSchema,
      name: "directorate_seal",
    });

    // Refreshed: the code moved after the seal; the target is re-pinned once.
    tool({
      description:
        "After directorate_report's freshness gate (Containment Drift): re-pin the target once and re-capture it (diff, snapshot, regions); regions whose content is unchanged keep their read receipts, and entries whose anchor or evidence changed reopen for re-verification.",
      *execute(input, c, name) {
        return yield* sessions.mutate(
          yield* sealIdOf(input.seal, "door"),
          ToolCall.make({
            actor: actor(c),
            callers: "owner",
            tool: name,
          }),
          (review) =>
            Effect.gen(function* execute() {
              const { seal } = review;

              if (seal.refreshes >= 1) {
                return yield* new ReviewConflict({
                  message:
                    "This seal was already re-contained once. Call directorate_report; it marks the directive stale if the artifact moved again.",
                });
              }

              const r = yield* refreshSeal(seal, yield* review.ledger);

              if (r.seal === seal) {
                return {
                  out: yield* done(
                    seal,
                    "No drift detected since containment."
                  ),
                };
              }

              return {
                ledger: r.ledger,
                out: yield* done(
                  r.seal,
                  `Re-contained. Changed: ${r.files.join(", ") || "none"}. Regions to read: ${r.newRegions.map((x) => x.id).join(" ") || "none"}. Reopened for re-verification: ${r.reopened.join(" ") || "none"}.`
                ),
                seal: r.seal,
              };
            })
        );
      },
      input: Schema.Struct({ seal: str }),
      name: "directorate_refresh",
    });
  };

  return { recover: binding.recover, tools };
});
