import { Effect, Option, Ref, Schema, Stream } from "effect";

import { ReviewObservation } from "#dispatch/ports.ts";
import { keepSettlingFromHost } from "#dispatch/reconcile.ts";
import { outstandingDispatches } from "#dispatch/run.ts";
import {
  finishedSince,
  isWaitReady,
  LOCKED_WAIT_REPLY,
  unroutedLeads,
  waitSummary,
} from "#dispatch/wait-summary.ts";
import { actorFromToolContext, str } from "#platform/platform.ts";
import type { DefineTool, Host } from "#platform/platform.ts";
import { Records, ReportReader, sealIdOf } from "#records/records.ts";
import { filedDirectiveReply } from "#report/relay-marker.ts";
import { budget, isLocked } from "#review/window.ts";
import { ReviewDoor, ToolCall, withBudgetFooter } from "#seal/seal.ts";

export const waitTool = (
  tool: DefineTool<
    Host | ReviewDoor | ReviewObservation | Records | ReportReader
  >
) => {
  tool({
    description:
      "Wait, without ending your turn, until one of this review's Auditor, Seat, or Compliance runs finishes, the budget phase changes, or (in iterate) a broken-today lead is streamed for verification. Returns who finished, the leads ready for Compliance now, the entries and verdicts each recorded, and who is still running; their handoffs follow as subagent messages. Call it whenever you would otherwise end your turn while they run.",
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

      if (start.leads !== undefined && start.leads.length > 0) {
        const ledger = yield* store.loadLedger(start.id);

        if (unroutedLeads(start, ledger).length) {
          return yield* withBudgetFooter(
            start,
            waitSummary(ledger, [], start, phase, phase)
          );
        }
      }

      const latest = yield* Ref.make(start);

      const followed = observation.observe(start.id).pipe(
        Stream.tap((seen) => Ref.set(latest, seen.seal)),
        Stream.takeUntil((seen) => isWaitReady(start, waiting, phase, seen)),
        Stream.runLast,
        Effect.withSpan("directorate_wait.follow")
      );

      const { phase: phaseNow, seal } = Option.getOrElse(
        yield* Effect.raceFirst(followed, keepSettlingFromHost(latest)),
        () => ({ phase, seal: start })
      );

      if (seal.reportedAt) {
        return {
          content: filedDirectiveReply(
            seal.id,
            yield* ReportReader.use((reports) => reports.readReport(seal.id))
          ),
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
