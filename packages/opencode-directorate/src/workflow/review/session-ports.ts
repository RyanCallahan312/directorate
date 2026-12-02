import { Effect, Option, Ref } from "effect";

import type { SessionId } from "../../platform/host-id.ts";
import type { SessionHints } from "../../platform/platform.ts";
import type { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { SessionMarkers, SessionRouting, takesPart } from "../../seal/seal.ts";
import type { sessionsBase } from "../../seal/seal.ts";

type Base = Effect.Success<typeof sessionsBase>;

export const reviewSessionRouting = (
  base: Pick<
    Base,
    | "active"
    | "agent"
    | "bind"
    | "boundSeals"
    | "boundTo"
    | "directory"
    | "hinted"
    | "info"
    | "interrupt"
    | "notify"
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
    hintSession: base.bind,
    hinted,
    hintedSeal: base.boundTo,
    hintedSeals: base.boundSeals,
    info: base.info,
    interrupt: base.interrupt,
    notify: base.notify,
  });
};

type ClearMarker = (session: SessionId, sealId: SealId) => Effect.Effect<void>;

export const reviewSessionMarkers = (
  base: Pick<Base, "release" | "putMarker" | "recordedSeal" | "removeMarkerIf">
) =>
  Effect.gen(function* makeReviewSessionMarkers() {
    const clearer = yield* Ref.make(Option.none<ClearMarker>());

    const close = Effect.fn("Sessions.close")(function* close(seal: Seal) {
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
      recordedMarker: base.recordedSeal,
      removeMarkerIf: base.removeMarkerIf,
    };

    return {
      clearWith,
      markers: SessionMarkers.of({ close, ...rawMarkers }),
    };
  });
