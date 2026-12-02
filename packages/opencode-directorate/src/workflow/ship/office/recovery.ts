import { Effect, Function, Option, Schema, Stream } from "effect";

import { warnUnlessInterrupted } from "../../../platform/error.ts";
import { SessionIdSchema } from "../../../platform/host-id.ts";
import type { SessionId } from "../../../platform/host-id.ts";
import {
  IO_CONCURRENCY,
  MailroomClosed,
  shipClaim,
} from "../../../platform/platform.ts";
import type {
  HostEvent,
  Mailroom,
  WriterCarryover,
} from "../../../platform/platform.ts";
import { isShipRunning } from "../state.ts";
import type { ShipStore } from "../storage.ts";
import type { ShipWriters } from "./writers.ts";

type RecoveryStore = Pick<ShipStore["Service"], "owns" | "scan">;

const decodeSession = Schema.decodeUnknownOption(
  Schema.Struct({ data: Schema.Struct({ sessionID: SessionIdSchema }) })
);

export const reconcileNamedShip = (
  event: HostEvent,
  reconcile: (sessionID: SessionId) => Effect.Effect<void>
) =>
  Option.match(decodeSession(event), {
    onNone: () => Effect.void,
    onSome: ({ data }) => reconcile(data.sessionID),
  });

const collectLocalRunningSessions = (
  storage: RecoveryStore,
  after?: string
): Effect.Effect<
  SessionId[],
  Effect.Error<ReturnType<RecoveryStore["scan"]>>
> =>
  storage.scan(after).pipe(
    Effect.flatMap(({ next, ships }) => {
      const localRunning = ships.flatMap(({ sessionID, snapshot }) =>
        isShipRunning(snapshot) && storage.owns(snapshot) ? [sessionID] : []
      );

      return next
        ? collectLocalRunningSessions(storage, next).pipe(
            Effect.map((rest) => [...localRunning, ...rest])
          )
        : Effect.succeed(localRunning);
    })
  );

export const shipRecovery = (
  { actors, wanted }: Pick<ShipWriters, "actors" | "wanted">,
  storage: RecoveryStore,
  carryover: Pick<WriterCarryover["Service"], "oweReconcile">,
  mailroom: Pick<Mailroom["Service"], "detach">
) => {
  const reconcile = (sessionID: SessionId) =>
    Effect.gen(function* markReconciliation() {
      if (!(yield* wanted(sessionID))) {
        return;
      }

      const event = { type: "RECONCILE" as const };

      if (yield* actors.direct(sessionID, event)) {
        return;
      }

      yield* carryover.oweReconcile(shipClaim(sessionID));

      const requestWriterReconciliation = actors.tell(sessionID, event).pipe(
        Effect.catchTag("MailroomClosed", () => Effect.void),
        warnUnlessInterrupted(`could not reconcile ship in ${sessionID}`)
      );

      yield* mailroom.detach(requestWriterReconciliation);
    }).pipe(warnUnlessInterrupted(`could not reconcile ship in ${sessionID}`));

  const localShips = collectLocalRunningSessions(storage);

  const requestWriterSnapshot = (sessionID: SessionId) =>
    actors.observe(sessionID).pipe(
      Stream.take(1),
      Stream.runDrain,
      Effect.as(false),
      Effect.catchTag("MailroomClosed", () => Effect.succeed(true)),
      warnUnlessInterrupted(`could not adopt ship in ${sessionID}`),
      Effect.map((refused) => refused === true)
    );

  const adoptLocalRunningShips = localShips.pipe(
    warnUnlessInterrupted("could not adopt this location's ships"),
    Effect.flatMap((found) =>
      Effect.forEach(found ?? [], requestWriterSnapshot, {
        concurrency: IO_CONCURRENCY,
      })
    ),
    Effect.flatMap((refused) =>
      refused.some(Function.identity)
        ? Effect.fail(new MailroomClosed({ key: "this Location's ships" }))
        : Effect.void
    )
  );

  const gap = Effect.gen(function* gap() {
    const ids = new Set([...(yield* actors.keys), ...(yield* localShips)]);

    yield* Effect.forEach(ids, reconcile, {
      concurrency: IO_CONCURRENCY,
      discard: true,
    });
  }).pipe(warnUnlessInterrupted("could not reconcile this location's ships"));

  return { bootRunning: adoptLocalRunningShips, gap, reconcile };
};
