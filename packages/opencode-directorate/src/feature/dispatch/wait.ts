import { Effect, Option, Schema, Stream } from "effect";

import { actorFromToolContext, str } from "../../platform/platform.ts";
import type { DefineTool } from "../../platform/platform.ts";
import { Records, ReportPublication, sealIdOf } from "../../records/records.ts";
import {
  ReviewDoor,
  ReviewObservation,
  ToolCall,
  withBudgetFooter,
} from "../../seal/seal.ts";
import { budget, isLocked } from "../../workflow/review/window.ts";
import { outstandingDispatches } from "./lifecycle.ts";
import {
  finishedSince,
  isWaitReady,
  LOCKED_WAIT_REPLY,
  waitSummary,
} from "./wait-summary.ts";

export const waitTool = (
  tool: DefineTool<ReviewDoor | ReviewObservation | Records | ReportPublication>
) => {
  tool({
    description:
      "Wait, without ending your turn, until one of this review's Auditor, Seat, or Compliance runs finishes or the budget phase changes. Returns who finished, the entries and verdicts each recorded, and who is still running; their handoffs follow as subagent messages. Call it whenever you would otherwise end your turn while they run.",
    *execute(input, c, name) {
      const door = yield* ReviewDoor;
      const observation = yield* ReviewObservation;
      const store = yield* Records;

      const start = yield* door.read(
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
        return yield* withBudgetFooter(
          start,
          "No Auditor, Seat, or Compliance runs are running. Decide or route the open entries, then call directorate_report."
        );
      }

      if (isLocked(phase)) {
        return yield* withBudgetFooter(start, LOCKED_WAIT_REPLY);
      }

      const { phase: phaseNow, seal } = Option.getOrElse(
        yield* observation.observe(start.id).pipe(
          Stream.takeUntil((seen) => isWaitReady(waiting, phase, seen)),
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

      return yield* withBudgetFooter(
        seal,
        waitSummary(ledger, finishedSince(waiting, seal), seal, phase, phaseNow)
      );
    },
    input: Schema.Struct({ seal: str }),
    name: "directorate_wait",
  });
};
