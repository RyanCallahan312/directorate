import { createEffectActor, snapshots } from "@xstate/effect";
import { Deferred, Effect, Option, Stream } from "effect";
import type { Context } from "effect";

import {
  KeyedActorFamily,
  RequestIdSchema,
  reviewClaim,
} from "../../platform/platform.ts";
import type {
  ChangeBulletin,
  Mailroom,
  RequestId,
  WriterCarryover,
} from "../../platform/platform.ts";
import { currentEpochMillis } from "../../platform/stored.ts";
import { Records, sameVersion } from "../../records/records.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type {
  LaunchOrigins,
  ReviewDoor,
  ReviewObservation,
  ReviewReconciliation,
  SessionMarkers,
  SessionRouting,
} from "../../seal/seal.ts";
import type { reviewArming } from "./effect/arming.ts";
import {
  foreignRecoveryProducer,
  RecoveryProducer,
} from "./foreign-recovery.ts";
import { reviewMachine } from "./machine/machine.ts";
import {
  activeStatePaths,
  announced,
  heldVersion,
  sameAnnouncement,
  writerReaders,
} from "./machine/selectors.ts";

export type ReviewPorts =
  | ReviewDoor
  | ReviewObservation
  | ReviewReconciliation
  | LaunchOrigins
  | SessionRouting
  | SessionMarkers;

export const recoveryHolderIds = (epoch: Mailroom["Service"]["epoch"]) => {
  let recoveryHolders = 0;

  return () => {
    recoveryHolders += 1;

    return RequestIdSchema.make(`${epoch}:recovery-holder:${recoveryHolders}`);
  };
};

export const hydrateReview =
  (
    ready: Deferred.Deferred<Context.Context<ReviewPorts>>,
    store: Records["Service"],
    arming: Effect.Success<ReturnType<typeof reviewArming>>,
    takeCapture: (id: SealId) => RequestId | undefined,
    takeReadMark: (id: SealId) => boolean,
    nextRecoveryHolder: ReturnType<typeof recoveryHolderIds>,
    carryover: WriterCarryover["Service"],
    bulletin: ChangeBulletin["Service"]
  ) =>
  (id: SealId) =>
    Effect.gen(function* hydrate() {
      const ports = yield* Deferred.await(ready);
      const key = reviewClaim(id);
      const capture = takeCapture(id);

      const stored = capture === undefined ? yield* store.open(id) : undefined;

      const armed = yield* arming.armed;
      const quiet = takeReadMark(id) || !armed;

      const owed = !quiet && (yield* carryover.takeReconcile(key));

      const recovery = yield* foreignRecoveryProducer.pipe(
        Effect.provideContext(ports),
        Effect.provideService(Records, store)
      );

      const holder = nextRecoveryHolder();

      const actor = yield* createEffectActor(reviewMachine, {
        input: {
          at: yield* currentEpochMillis,
          capture,
          holder,
          id,
          loadedAt: yield* arming.sample,
          owed,
          quiet,
          seal: stored?.seal,
          version: stored?.version,
        },
      }).pipe(
        Effect.provideContext(ports),
        Effect.provideService(RecoveryProducer, recovery)
      );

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
      yielding: () => ({ type: "YIELD" as const }),
    })
  );

type ReviewOffice = Effect.Success<ReturnType<typeof registerReviewOffice>>;

export const reviewWriterViews = (office: ReviewOffice) => {
  const running = (id: SealId) =>
    office.actor(id).pipe(Effect.map(Option.getOrUndefined));

  const startReviewWriter = (id: SealId) =>
    office
      .observe(id)
      .pipe(Stream.take(1), Stream.runDrain, Effect.withSpan("Review.adopt"));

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

  return { hydrateReview: startReviewWriter, running, states: liveStatePaths };
};
