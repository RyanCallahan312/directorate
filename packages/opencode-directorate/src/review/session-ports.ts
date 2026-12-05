import { Context, Effect, Option, Ref } from "effect";

import type { SessionId } from "../platform/host-id.ts";
import type { Host, SessionHints } from "../platform/platform.ts";
import type { Seal } from "../seal/record.ts";
import type { SealId } from "../seal/seal-id.ts";
import { SessionRouting, takesPart } from "../seal/seal.ts";
import type { sessionsBase } from "../seal/seal.ts";

type Base = Effect.Success<typeof sessionsBase>;

export const reviewSessionRouting = (
  base: Pick<
    Base,
    | "active"
    | "agent"
    | "directory"
    | "hintSession"
    | "hinted"
    | "hintedSeal"
    | "hintedSeals"
    | "info"
    | "interrupt"
  >,
  hints: Pick<SessionHints["Service"], "sealHint">,
  committed: (seal: SealId) => Effect.Effect<Option.Option<Seal | undefined>>
) => {
  const hinted = (sessionID: SessionId) =>
    Effect.gen(function* liveFirst() {
      const hint = yield* hints.sealHint(sessionID);

      const live =
        hint === undefined
          ? Option.none()
          : (yield* committed(hint)).pipe(Option.flatMap(Option.fromNullishOr));

      if (
        Option.isSome(live) &&
        !live.value.reportedAt &&
        takesPart(live.value, sessionID)
      ) {
        return live.value;
      }

      return yield* base.hinted(sessionID);
    });

  return SessionRouting.of({
    active: base.active,
    agent: base.agent,
    directory: base.directory,
    hintSession: base.hintSession,
    hinted,
    hintedSeal: base.hintedSeal,
    hintedSeals: base.hintedSeals,
    info: base.info,
    interrupt: base.interrupt,
  });
};

type ClearMarker = (session: SessionId, sealId: SealId) => Effect.Effect<void>;

interface SessionMarkersService {
  readonly clearWith: (clear: ClearMarker) => Effect.Effect<void>;
  readonly close: (seal: Seal) => Effect.Effect<void>;
  putMarker: (
    sessionID: SessionId,
    seal: Seal
  ) => ReturnType<Host["Service"]["session"]["instructions"]["entry"]["put"]>;
  recordedMarker: (sessionID: SessionId) => Effect.Effect<SealId | undefined>;
  removeMarkerIf: (sessionID: SessionId, sealId: SealId) => Effect.Effect<void>;
}

export class SessionMarkers extends Context.Service<
  SessionMarkers,
  SessionMarkersService
>()("directorate/SessionMarkers") {}

export const reviewSessionMarkers = (
  base: Pick<
    Base,
    "release" | "putMarker" | "recordedMarker" | "removeMarkerIf"
  >
) =>
  Effect.gen(function* makeReviewSessionMarkers() {
    const clearer = yield* Ref.make(Option.none<ClearMarker>());

    const close = Effect.fn("SessionMarkers.close")(function* close(
      seal: Seal
    ) {
      yield* base.release(seal);

      const owner = seal.ownerSession;

      if (owner) {
        yield* Option.match(yield* Ref.get(clearer), {
          onNone: () => base.removeMarkerIf(owner, seal.id),
          onSome: (clear) => clear(owner, seal.id),
        });
      }
    });

    const clearWith = (clear: ClearMarker) =>
      Ref.set(clearer, Option.some(clear));

    const rawMarkers = {
      putMarker: base.putMarker,
      recordedMarker: base.recordedMarker,
      removeMarkerIf: base.removeMarkerIf,
    };

    return SessionMarkers.of({
      clearWith,
      close,
      ...rawMarkers,
    });
  });
