import { createEffectActor, snapshots } from "@xstate/effect";
import { Deferred, Effect, Option, Stream } from "effect";
import type { Context } from "effect";

import type { LaunchOrigins, ReviewObservation } from "#dispatch/dispatch.ts";
import { KeyedActorFamily, reviewClaim } from "#platform/platform.ts";
import type { ChangeBulletin, RequestId } from "#platform/platform.ts";
import { currentEpochMillis } from "#platform/stored.ts";
import { sameVersion } from "#records/records.ts";
import type { Records } from "#records/records.ts";
import { reviewMachine } from "#review/machine/machine.ts";
import {
  activeStatePaths,
  announced,
  heldVersion,
  sameAnnouncement,
  writerReaders,
} from "#review/machine/selectors.ts";
import type { SessionMarkers } from "#review/session-ports.ts";
import type { SealId } from "#seal/seal-id.ts";
import type { ReviewDoor, SessionRouting } from "#seal/seal.ts";

export type ReviewPorts =
  | ReviewDoor
  | ReviewObservation
  | LaunchOrigins
  | SessionRouting
  | SessionMarkers;

export const hydrateReview =
  (
    ready: Deferred.Deferred<Context.Context<ReviewPorts>>,
    store: Records["Service"],
    takeCapture: (id: SealId) => RequestId | undefined,
    bulletin: ChangeBulletin["Service"]
  ) =>
  (id: SealId) =>
    Effect.gen(function* hydrate() {
      const ports = yield* Deferred.await(ready);
      const key = reviewClaim(id);
      const capture = takeCapture(id);

      const stored = capture === undefined ? yield* store.open(id) : undefined;

      const actor = yield* createEffectActor(reviewMachine, {
        input: {
          at: yield* currentEpochMillis,
          capture,
          id,
          seal: stored?.seal,
          version: stored?.version,
        },
      }).pipe(Effect.provideContext(ports));

      yield* snapshots(actor).pipe(
        Stream.map(announced),
        Stream.changesWith(sameAnnouncement),
        Stream.runForEach(() => bulletin.announce(key)),
        Effect.forkScoped
      );

      return actor;
    });

export const registerReviewOffice = (
  store: Records["Service"],
  hydrate: ReturnType<typeof hydrateReview>
) =>
  KeyedActorFamily.use((family) =>
    family.register({
      ...writerReaders,
      cancel: (requestId) => ({ requestId, type: "cancel" as const }),
      claim: reviewClaim,
      hydrate,
      stale: (id, actor) => {
        const held = heldVersion(actor);

        return held === undefined
          ? Effect.succeedNone
          : store.version(id).pipe(
              Effect.map((version) =>
                sameVersion(version, held)
                  ? Option.none()
                  : Option.some({ type: "STORE_CHANGED" as const })
              ),
              Effect.orElseSucceed(() => Option.none())
            );
      },
    })
  );

type ReviewOffice = Effect.Success<ReturnType<typeof registerReviewOffice>>;

export const reviewWriterViews = (office: ReviewOffice) => {
  const running = (id: SealId) =>
    office
      .actor(id)
      .pipe(
        Effect.map(Option.filter(writerReaders.running)),
        Effect.map(Option.getOrUndefined)
      );

  const liveStatePaths = (id: SealId) =>
    Stream.unwrap(
      running(id).pipe(
        Effect.map((actor) =>
          actor
            ? snapshots(actor).pipe(Stream.map(activeStatePaths))
            : Stream.empty
        )
      )
    );

  return { running, states: liveStatePaths };
};
