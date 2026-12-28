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
import { pendingWork } from "#review/readiness.ts";
import { budget, isLocked } from "#review/window.ts";
import type { SealId } from "#seal/seal-id.ts";
import { ReviewDoor, ToolCall, withBudgetFooter } from "#seal/seal.ts";

const filed = Effect.fnUntraced(function* filed(id: SealId) {
  return {
    content: filedDirectiveReply(
      id,
      yield* ReportReader.use((reports) => reports.readReport(id))
    ),
  };
});

export const waitTool = (
  tool: DefineTool<
    Host | ReviewDoor | ReviewObservation | Records | ReportReader
  >
) => {
  tool({
    description:
      "Wait, without ending your turn, until one of this review's Auditor, Seat, or Compliance runs finishes, the budget phase changes, or a high-impact lead is streamed for verification. Returns who finished, the leads ready for Compliance now, the entries and verdicts each recorded, and who is still running; their handoffs follow as subagent messages. Call it whenever you would otherwise end your turn while they run.",
    *execute(input, c, name) {
      const door = yield* ReviewDoor;
      const observation = yield* ReviewObservation;
      const store = yield* Records;

      const initial = yield* door.read(
        yield* sealIdOf(input.seal, "door"),
        ToolCall.make({
          actor: actorFromToolContext(c),
          callers: "owner",
          lockdown: "exempt",
          tool: name,
        }),
        (seal) => store.open(seal.id)
      );

      const { seal: start, ledger: opening } = initial;
      const { phase } = yield* budget(start.window);
      const waiting = outstandingDispatches(start);

      if (start.reportedAt) {
        return yield* filed(start.id);
      }

      if (isLocked(phase)) {
        return yield* withBudgetFooter(start, LOCKED_WAIT_REPLY);
      }

      if (!waiting.length) {
        return yield* withBudgetFooter(
          start,
          [
            "No Auditor, Seat, or Compliance runs are running. Decide or route the open entries, then call directorate_report.",
            ...pendingWork(start, opening),
          ].join("\n")
        );
      }

      if (unroutedLeads(start, opening).length) {
        return yield* withBudgetFooter(
          start,
          waitSummary(opening, [], start, phase, phase)
        );
      }

      const latest = yield* Ref.make(start);

      const followed = observation.observe(start.id).pipe(
        Stream.tap((seen) => Ref.set(latest, seen.seal)),
        Stream.takeUntil((seen) => isWaitReady(start, waiting, phase, seen)),
        Stream.runLast,
        Effect.withSpan("directorate_wait.follow")
      );

      const observed = Option.getOrElse(
        yield* Effect.raceFirst(followed, keepSettlingFromHost(latest)),
        () => ({ phase, seal: start })
      );

      if (observed.seal.reportedAt) {
        return yield* filed(start.id);
      }

      const { seal, ledger } = yield* store.open(start.id);

      if (seal.reportedAt) {
        return yield* filed(seal.id);
      }

      const now = yield* budget(seal.window);

      return yield* withBudgetFooter(
        seal,
        waitSummary(
          ledger,
          finishedSince(waiting, seal),
          seal,
          phase,
          now.phase
        )
      );
    },
    input: Schema.Struct({ seal: str }),
    name: "directorate_wait",
  });
};
