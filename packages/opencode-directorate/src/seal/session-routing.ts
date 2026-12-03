import { Effect, Option } from "effect";

import { dispatchableNamed } from "../feature/agents/agent.ts";
import { outstandingDispatches } from "../feature/dispatch/lifecycle.ts";
import { ignore } from "../platform/error.ts";
import type { SessionId } from "../platform/host-id.ts";
import { beforeHookDeadline } from "../platform/platform.ts";
import type {
  HookDeadlinePassed,
  Host,
  SessionHints,
} from "../platform/platform.ts";
import type { Seal } from "./record.ts";
import type { SealId } from "./seal-id.ts";

export const takesPart = (s: Seal, sessionID: SessionId) =>
  s.ownerSession === sessionID ||
  s.children.some((ch) => ch.session === sessionID);

interface RoutingRecords {
  readonly find: (sealId: SealId) => Effect.Effect<Seal | undefined>;
  readonly list: () => Effect.Effect<Seal[]>;
}

type RecordedMarker = (
  sessionID: SessionId
) => Effect.Effect<SealId | undefined>;

type RoutingRead<E> = <A, X>(
  waited: string,
  wait: Effect.Effect<A, X>
) => Effect.Effect<A, X | E>;

const sessionHost = (host: Host["Service"]) => {
  const interrupt = (sessionID: SessionId) =>
    host.session
      .interrupt({ resume: false, sessionID })
      .pipe(ignore(`could not interrupt ${sessionID}`));

  const info = Effect.fnUntraced(function* info(sessionID: SessionId) {
    return Option.getOrUndefined(
      yield* host.session.get({ sessionID }).pipe(Effect.option)
    );
  });

  return {
    agent: (sessionID: SessionId) =>
      info(sessionID).pipe(Effect.map((i) => i?.agent)),
    directory: (sessionID: SessionId) =>
      info(sessionID).pipe(Effect.map((i) => i?.location.directory)),
    info,
    interrupt,
  };
};

const activeSealReader =
  <E>(records: RoutingRecords, sessionID: SessionId, read: RoutingRead<E>) =>
  (id: SealId | undefined) =>
    id
      ? read(`the seal ${id}`, records.find(id)).pipe(
          Effect.map((s) =>
            s && !s.reportedAt && takesPart(s, sessionID) ? s : undefined
          )
        )
      : Effect.undefined;

const sessionLookup =
  (
    claims: SessionHints["Service"],
    records: RoutingRecords,
    recordedMarker: RecordedMarker,
    info: ReturnType<typeof sessionHost>["info"]
  ) =>
  <E, F>(
    sessionID: SessionId,
    read: RoutingRead<E>,
    takenOver?: Effect.Effect<Seal | undefined, F>
  ) =>
    Effect.gen(function* lookingUp() {
      const cached = yield* claims.sealHint(sessionID);

      const loadActive = activeSealReader(records, sessionID, read);

      const bound = yield* loadActive(cached);

      if (bound) {
        return bound;
      }

      if (cached) {
        yield* claims.dropSealHint(sessionID, cached);
      }

      let seal = yield* loadActive(
        yield* read(`the marker of ${sessionID}`, recordedMarker(sessionID))
      );

      if (!seal) {
        const parentID =
          (yield* claims.parentHint(sessionID)) ??
          (yield* read(`the record of ${sessionID}`, info(sessionID)))
            ?.parentID;

        if (parentID) {
          seal =
            (yield* loadActive(yield* claims.sealHint(parentID))) ??
            (yield* loadActive(
              yield* read(`the marker of ${parentID}`, recordedMarker(parentID))
            ));

          if (
            !seal &&
            takenOver &&
            dispatchableNamed(
              (yield* read(`the record of ${sessionID}`, info(sessionID)))
                ?.agent
            )
          ) {
            seal = yield* takenOver;
          }
        }
      }

      if (seal) {
        yield* claims.hintSeal(sessionID, seal.id);
      }

      return seal;
    });

const sessionQueries = (
  records: RoutingRecords,
  lookup: ReturnType<typeof sessionLookup>
) => {
  const active = Effect.fn("SessionRouting.active")(function* active(
    sessionID: SessionId
  ) {
    return yield* lookup<never, Effect.Error<ReturnType<typeof records.list>>>(
      sessionID,
      (_, wait) => wait,
      records
        .list()
        .pipe(
          Effect.map((seals) =>
            seals.find(
              (s) =>
                !s.reportedAt &&
                s.children.some((ch) => ch.session === sessionID)
            )
          )
        )
    );
  });

  const hinted = Effect.fn("SessionRouting.hinted")(function* hinted(
    sessionID: SessionId
  ) {
    return yield* lookup<HookDeadlinePassed, never>(sessionID, (waited, wait) =>
      wait.pipe(beforeHookDeadline(waited))
    );
  });

  return { active, hinted };
};

const sessionBindings = (
  claims: SessionHints["Service"],
  interrupt: ReturnType<typeof sessionHost>["interrupt"]
) => {
  const hintedSeal = (sessionID: SessionId) => claims.sealHint(sessionID);

  const hintSession = (sessionID: SessionId, sealId: SealId) =>
    claims.hintSeal(sessionID, sealId);

  const attend = Effect.fnUntraced(function* attend(
    sessionID: SessionId,
    seal: Seal
  ) {
    if (takesPart(seal, sessionID) && !seal.reportedAt) {
      yield* hintSession(sessionID, seal.id);
    }

    return seal;
  });

  const release = Effect.fnUntraced(function* release(seal: Seal) {
    yield* Effect.forEach(
      outstandingDispatches(seal).flatMap((ch) =>
        ch.session ? [ch.session] : []
      ),
      interrupt,
      { concurrency: "unbounded", discard: true }
    );

    for (const [session, hintedTo] of yield* claims.sealHints) {
      if (hintedTo === seal.id) {
        yield* claims.dropSealHint(session, seal.id);
      }
    }
  });

  return {
    attend,
    hintSession,
    hintedSeal,
    hintedSeals: claims.sealHints.pipe(
      Effect.map((hints) => new Set(hints.values()))
    ),
    moveBinding: Effect.fnUntraced(function* moveBinding(
      seal: Seal,
      previousOwner: SessionId | undefined
    ) {
      if (!seal.ownerSession) {
        return;
      }

      if (previousOwner) {
        yield* claims.dropSealHint(previousOwner, seal.id);
      }

      yield* claims.hintSeal(seal.ownerSession, seal.id);
    }),
    release,
  };
};

export const sessionRouting = (
  host: Host["Service"],
  claims: SessionHints["Service"],
  records: RoutingRecords,
  recordedMarker: RecordedMarker
) => {
  const session = sessionHost(host);

  return {
    ...session,
    ...sessionBindings(claims, session.interrupt),
    ...sessionQueries(
      records,
      sessionLookup(claims, records, recordedMarker, session.info)
    ),
  };
};
