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

export const sessionRouting = (
  host: Host["Service"],
  claims: SessionHints["Service"],
  records: {
    readonly find: (sealId: SealId) => Effect.Effect<Seal | undefined>;
    readonly list: () => Effect.Effect<Seal[]>;
  },
  recordedSeal: (sessionID: SessionId) => Effect.Effect<SealId | undefined>
) => {
  const boundTo = (sessionID: SessionId) => claims.sealHint(sessionID);

  const bind = (sessionID: SessionId, sealId: SealId) =>
    claims.hintSeal(sessionID, sealId);

  const interrupt = (sessionID: SessionId) =>
    host.session
      .interrupt({ resume: false, sessionID })
      .pipe(ignore(`could not interrupt ${sessionID}`));

  const info = Effect.fnUntraced(function* info(sessionID: SessionId) {
    return Option.getOrUndefined(
      yield* host.session.get({ sessionID }).pipe(Effect.option)
    );
  });

  const lookup = <E, F>(
    sessionID: SessionId,
    read: <A, X>(
      waited: string,
      wait: Effect.Effect<A, X>
    ) => Effect.Effect<A, X | E>,
    takenOver?: Effect.Effect<Seal | undefined, F>
  ) =>
    Effect.gen(function* lookingUp() {
      const cached = yield* boundTo(sessionID);

      const loadActive = (id: SealId | undefined) =>
        id
          ? read(`the seal ${id}`, records.find(id)).pipe(
              Effect.map((s) =>
                s && !s.reportedAt && takesPart(s, sessionID) ? s : undefined
              )
            )
          : Effect.undefined;

      const bound = yield* loadActive(cached);

      if (bound) {
        return bound;
      }

      if (cached) {
        yield* claims.dropSealHint(sessionID, cached);
      }

      let seal = yield* loadActive(
        yield* read(`the marker of ${sessionID}`, recordedSeal(sessionID))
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
              yield* read(`the marker of ${parentID}`, recordedSeal(parentID))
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
        yield* bind(sessionID, seal.id);
      }

      return seal;
    });

  const active = Effect.fn("Sessions.active")(function* active(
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

  const hinted = Effect.fn("Sessions.hinted")(function* hinted(
    sessionID: SessionId
  ) {
    return yield* lookup<HookDeadlinePassed, never>(sessionID, (waited, wait) =>
      wait.pipe(beforeHookDeadline(waited))
    );
  });

  const attend = Effect.fnUntraced(function* attend(
    sessionID: SessionId,
    seal: Seal
  ) {
    if (takesPart(seal, sessionID) && !seal.reportedAt) {
      yield* bind(sessionID, seal.id);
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
    active,
    agent: (sessionID: SessionId) =>
      info(sessionID).pipe(Effect.map((i) => i?.agent)),
    attend,
    bind,
    boundSeals: claims.sealHints.pipe(
      Effect.map((hints) => new Set(hints.values()))
    ),
    boundTo,
    directory: (sessionID: SessionId) =>
      info(sessionID).pipe(Effect.map((i) => i?.location.directory)),
    hinted,
    info,
    interrupt,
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
