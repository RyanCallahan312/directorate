// The watchdog: what is left of the 30-second sweep now that each live review keeps its own clock and does its own
// unattended work. It arms the Review bureau with this activation's load time and unattended filer, and every 30 seconds
// runs the ship sweep and asks each home review to do the work it owes (the deadline filing, settling runs missed across
// a reload, waking a stalled Liaison); a home review without a live actor comes up then. Station replaces it, adopting
// home reviews at boot (ReviewBureau.adopt).
import { Clock, Effect, Option, Schedule } from "effect";

import { orWarn, recover } from "../../platform/error.ts";
import { Git, Host } from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { Sessions } from "../../seal/seal.ts";
import { ReviewBureau } from "./bureau.ts";
import type { AutoReporter } from "./tools.ts";

/** The span the sweep's own sleeps run in, apart from the work it asks of each review. */
const SWEEP_SPAN = "Directorate.watchdog";

/**
 * The watchdog. `loadedAt` is when this plugin instance loaded: only reviews sealed before it are woken. Each sweep runs
 * `recoverShips` first, so stalled ships recover too.
 */
export const watchdog = Effect.fnUntraced(function* watchdog(
  loadedAt: number,
  autoReport: AutoReporter,
  recoverShips: Effect.Effect<void>
) {
  const host = yield* Host;
  const sessions = yield* Sessions;
  const store = yield* Records;
  const bureau = yield* ReviewBureau;

  // The filer runs in the actors' own effects, with the services it needs from here.
  const filing =
    yield* Effect.context<Effect.Services<ReturnType<AutoReporter>>>();

  yield* bureau.arm(loadedAt, (id, reason, abandonedBy) =>
    autoReport(id, reason, abandonedBy).pipe(Effect.provideContext(filing))
  );

  // Outside a repository there is none to match; any other git failure leaves the watchdog running without one.
  const myRepo = yield* (yield* Git)
    .rootOption(host.location.directory)
    .pipe(
      Effect.map(Option.getOrUndefined),
      orWarn(
        `cannot find the repository of ${host.location.directory}; the watchdog recovers only this instance's reviews`
      )
    );

  /** Seals a sweep found reported, never read again: a reported seal never reopens. */
  const reported = new Set<SealId>();

  /**
   * Seals a sweep found another instance's, by the modifiedAt it saw them at: one unchanged since, and not bound here, is
   * not read again. A takeover writes the seal, so it is read again once its host, repository, or owner changes.
   */
  const othersAt = new Map<SealId, number>();

  /** Margin for filesystem mtime granularity: a seal written this close to a sweep's start is read again next sweep. */
  const MTIME_SLACK_MS = 2000;

  /**
   * This activation's open reviews: after a reload no session is bound yet, so they are its own (by the instance that
   * sealed them), wherever their repository is, and any review of this repository.
   */
  const home = Effect.gen(function* home() {
    const bound = yield* sessions.boundSeals;
    const now = yield* Clock.currentTimeMillis;
    const skip = new Set(reported);

    for (const [id, at] of othersAt) {
      if (!bound.has(id) && (yield* store.modifiedAt(id)) === at) {
        skip.add(id);
      } else {
        othersAt.delete(id);
      }
    }

    const mine: Seal[] = [];

    for (const seal of yield* store.listWithout(skip)) {
      if (seal.reportedAt) {
        reported.add(seal.id);
        continue;
      }

      if (
        bound.has(seal.id) ||
        seal.host === host.location.directory ||
        (myRepo !== undefined && seal.repo === myRepo)
      ) {
        mine.push(seal);
        continue;
      }

      // Remembered only if written well before this sweep read it: a write since then shows a newer modifiedAt.
      const at = yield* store.modifiedAt(seal.id);

      if (at !== undefined && at + MTIME_SLACK_MS < now) {
        othersAt.set(seal.id, at);
      }
    }

    return mine;
  });

  // Each home review's actor does what it owes; the sweep waits for it, one review at a time.
  const sweep = Effect.gen(function* sweep() {
    yield* recoverShips.pipe(recover("ship recovery sweep failed"));

    for (const seal of yield* home) {
      yield* bureau
        .check(seal.id)
        .pipe(recover(`could not recover review ${seal.id}`));
    }
  }).pipe(Effect.withSpan("Directorate.sweep"));

  yield* sweep.pipe(
    recover("deadline sweep failed"),
    Effect.repeat(Schedule.spaced("30 seconds")),
    Effect.delay("30 seconds"),
    Effect.withSpan(SWEEP_SPAN),
    Effect.forkScoped
  );
});
