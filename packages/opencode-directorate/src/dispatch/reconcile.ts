import { Duration, Effect, Option, Ref, Schedule } from "effect";

import { isTerminal } from "#dispatch/run.ts";
import {
  hostEnds,
  hostSettleable,
  settledFromHost,
} from "#dispatch/settlement.ts";
import { orWarn } from "#platform/error.ts";
import {
  Host,
  IO_CONCURRENCY,
  readHostExecutionEnd,
} from "#platform/platform.ts";
import type { Seal } from "#seal/record.ts";
import type { SealId } from "#seal/seal-id.ts";
import { BackgroundWrite, ReviewDoor } from "#seal/seal.ts";
import type { ToolCall } from "#seal/seal.ts";

const HOST_SETTLEMENT_EVERY = Duration.seconds(15);

const hostEndsOf = Effect.fnUntraced(function* hostEndsOf(
  host: Host["Service"],
  seal: Seal
) {
  const reads = yield* Effect.forEach(
    hostSettleable(seal).flatMap((run) =>
      run.session ? [{ run, session: run.session }] : []
    ),
    ({ run, session }) =>
      readHostExecutionEnd(host, session).pipe(
        Effect.map(Option.filter((end) => hostEnds(seal, run, end))),
        Effect.map(Option.map((end) => ({ call: run.call, end })))
      ),
    { concurrency: IO_CONCURRENCY }
  );

  return reads.flatMap((read) => Option.toArray(read));
});

/**
 * Settles the review's running fresh runs whose session the host records as settled since the run started, for an end
 * event the review never heard. Returns the runs it settled.
 */
export const settleFromHost = Effect.fn("Directorate.settleFromHost")(
  function* settleFromHost(seal: Seal) {
    const host = yield* Host;
    const door = yield* ReviewDoor;
    const ended = yield* hostEndsOf(host, seal);

    yield* Effect.annotateCurrentSpan({ hostEnded: ended.length });

    if (!ended.length) {
      return [];
    }

    const settled = yield* door
      .mutate(seal.id, BackgroundWrite.make({}), ({ seal: current }) =>
        Effect.sync(() => {
          let next: Seal | undefined;

          for (const { call, end } of ended) {
            next = settledFromHost(next ?? current, call, end) ?? next;
          }

          return {
            out: (next?.children ?? []).filter(
              (run) =>
                isTerminal(run) &&
                ended.some(({ call }) => call === run.call) &&
                current.children.some(
                  (was) => was.call === run.call && !isTerminal(was)
                )
            ),
            seal: next,
          };
        })
      )
      .pipe(orWarn(`could not settle finished runs in ${seal.id}`, []));

    const runs = settled ?? [];

    yield* Effect.annotateCurrentSpan({ hostSettled: runs.length });

    if (runs.length) {
      yield* Effect.logDebug(
        `[directorate] the host had settled ${runs.map((run) => `${run.agent} ${run.session ?? run.call}`).join(", ")} in ${seal.id} without the review hearing it`
      );
    }

    return runs;
  }
);

/** Settles from the host now and then again while `seen` follows the review; never completes on its own. */
export const keepSettlingFromHost = (seen: Ref.Ref<Seal>) =>
  Ref.get(seen).pipe(
    Effect.flatMap(settleFromHost),
    Effect.repeat(Schedule.spaced(HOST_SETTLEMENT_EVERY)),
    Effect.andThen(Effect.never)
  );

/** Before filing, settles what the host already finished, so the gates see the review as it stands. */
export const settleBeforeReport = (sealId: SealId, call: ToolCall) =>
  ReviewDoor.use((door) => door.read(sealId, call, Effect.succeed)).pipe(
    Effect.flatMap((seal) =>
      seal.reportedAt ? Effect.void : Effect.asVoid(settleFromHost(seal))
    ),
    Effect.ignore
  );
