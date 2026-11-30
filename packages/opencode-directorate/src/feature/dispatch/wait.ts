// Waiting: the Liaison stays in its turn while its subagents work. Ending the turn instead would hand a calling agent
// an unfinished review, and leave that agent to finish it. Their handoffs arrive as messages at the next step.
import { DateTime, Effect, Option, Schema, Stream } from "effect";

import { actorFromToolContext, str } from "../../platform/platform.ts";
import type { DefineTool } from "../../platform/platform.ts";
import { Records, ReportPublication, sealIdOf } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import { done, Sessions, ToolCall } from "../../seal/seal.ts";
import { budget, isLocked } from "../../workflow/review/window.ts";
import {
  dispatchName,
  outstandingDispatches,
  perSession,
} from "./lifecycle.ts";
import type { Dispatch } from "./lifecycle.ts";

export const waitTool = (
  tool: DefineTool<Sessions | Records | ReportPublication>
) => {
  tool({
    description:
      "Wait, without ending your turn, until one of this review's Auditor, Seat, or Compliance runs finishes or the budget phase changes. Returns who finished, the entries and verdicts each recorded, and who is still running; their handoffs follow as subagent messages. Call it whenever you would otherwise end your turn while they run.",
    *execute(input, c, name) {
      const sessions = yield* Sessions;
      const store = yield* Records;

      const start = yield* sessions.read(
        yield* sealIdOf(input.seal, "door"),
        ToolCall.make({
          actor: actorFromToolContext(c),
          callers: "owner",
          lockdown: "exempt",
          tool: name,
        }),
        Effect.succeed
      );

      const { phase } = yield* budget(start.window);
      const waiting = outstandingDispatches(start);

      if (!waiting.length) {
        return yield* done(
          start,
          "No Auditor, Seat, or Compliance runs are running. Decide or route the open entries, then call directorate_report."
        );
      }

      if (isLocked(phase)) {
        return yield* done(
          start,
          "The budget is locked: call directorate_report now; it stops the runs still going."
        );
      }

      const ended = (seal: Seal) => {
        const still = new Set(outstandingDispatches(seal).map((x) => x.call));

        return seal.children.filter(
          (x) => waiting.some((w) => w.call === x.call) && !still.has(x.call)
        );
      };

      // The session events and the review's deadline filing write the seal: follow its committed changes and phase moves until
      // something the Liaison acts on changed. Observing starts from the committed seal now, so a change committed since
      // the read above is seen first.
      const { phase: phaseNow, seal } = Option.getOrElse(
        yield* sessions.observe(start.id).pipe(
          Stream.takeUntil(
            (seen) =>
              seen.seal.reportedAt !== undefined ||
              seen.phase !== phase ||
              ended(seen.seal).length > 0
          ),
          Stream.runLast,
          Effect.withSpan("directorate_wait.follow")
        ),
        () => ({ phase, seal: start })
      );

      if (seal.reportedAt) {
        return {
          content: `The deadline passed and The Directorate filed the Directive. Output it verbatim:\n\n${yield* ReportPublication.use((reports) => reports.readReport(seal.id))}`,
        };
      }

      const ledger = yield* store.loadLedger(seal.id);

      /** What this run recorded: a follow-up reports its own round, not the session's earlier ones. */
      const recorded = (x: Dispatch) => {
        const since = (at: DateTime.Utc) =>
          DateTime.toEpochMillis(at) >= DateTime.toEpochMillis(x.startedAt);

        const raised = ledger.entries
          .filter((e) => e.raisedBy.session === x.session && since(e.createdAt))
          .map((e) => e.id);

        const decided = ledger.entries.flatMap((e) =>
          [...(e.history ?? []), ...e.verdicts]
            .values()
            .filter((v) => v.by.session === x.session && since(v.at))
            .map((v) => `${e.id} ${v.verdict}`)
            .toArray()
        );

        return (
          [
            raised.length ? `raised ${raised.join(", ")}` : "",
            decided.length ? `decided ${[...new Set(decided)].join(", ")}` : "",
          ]
            .filter(Boolean)
            .join("; ") || "recorded nothing"
        );
      };

      const still = perSession(outstandingDispatches(seal));

      const lines = perSession(ended(seal)).map(
        (x) =>
          `- ${dispatchName(x)} ${x.status}${x.session ? ` (${x.session})` : ""}: ${recorded(x)}`
      );

      if (isLocked(phaseNow)) {
        lines.push(
          "The budget is locked: call directorate_report now; it stops the runs still going."
        );
      } else {
        if (phaseNow !== phase) {
          lines.push(
            `The budget moved to ${phaseNow}; follow the budget line below.`
          );
        }

        lines.push(
          still.length
            ? `Still running (${still.length}): ${still.map((x) => `${dispatchName(x)}${x.session ? ` (${x.session})` : ""}`).join(", ")}. Decide or route what finished, then call directorate_wait again; do not end your turn while any run.`
            : "Nothing else is running. Decide or route the new entries, then call directorate_report."
        );
      }

      return yield* done(seal, lines.join("\n"));
    },
    input: Schema.Struct({ seal: str }),
    name: "directorate_wait",
  });
};
