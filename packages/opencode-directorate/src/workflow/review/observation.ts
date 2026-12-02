import { createEffectActor, snapshots } from "@xstate/effect";
import {
  DateTime,
  Duration,
  Effect,
  Function,
  Option,
  Predicate,
  Queue,
  Schema,
  Stream,
} from "effect";
import type { Cause } from "effect";
import type { SnapshotFrom } from "xstate";

import { reviewClaim } from "../../platform/platform.ts";
import type {
  ClaimHolder,
  ClaimKey,
  ChangeBulletin,
  MailroomError,
  WriterClaims,
} from "../../platform/platform.ts";
import { currentEpochMillis } from "../../platform/stored.ts";
import { sameVersion, StoreVersion } from "../../records/records.ts";
import type { Records } from "../../records/records.ts";
import { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { ObservedSchema } from "../../seal/seal.ts";
import type { ReviewObservation } from "../../seal/seal.ts";
import type { reviewMachine } from "./machine/machine.ts";
import { committedSeal } from "./machine/selectors.ts";
import {
  LocatedSchema,
  ObserverDesk,
  observerDeskOf,
} from "./observer/definition.ts";
import { observerMachine } from "./observer/machine/machine.ts";
import type { reviewReading } from "./observer/reading.ts";
import { budget, PhaseSchema } from "./window.ts";
import type { reviewWriterViews } from "./writer-office.ts";

const samePhase = Schema.toEquivalence(PhaseSchema);

const SeenSchema = Schema.Struct({ seal: Seal, version: StoreVersion });

interface ReviewViews {
  readonly hasLocal: (id: SealId) => Effect.Effect<boolean>;
  readonly localSeals: (
    id: SealId
  ) => Effect.Effect<Stream.Stream<Seal> | undefined>;
  readonly adoptedSeals: (
    id: SealId,
    unmark: Effect.Effect<boolean>
  ) => Stream.Stream<
    Seal,
    MailroomError | Effect.Error<ReturnType<Records["Service"]["open"]>>
  >;
}

const nextBoundary = (seal: Seal) =>
  currentEpochMillis.pipe(
    Effect.map((now) => {
      const boundary = [
        seal.window.drainsAt,
        DateTime.toEpochMillis(seal.deadline),
      ].find((at) => at > now);

      return boundary === undefined
        ? undefined
        : Duration.millis(boundary - now);
    })
  );

const announcedOr = (
  heard: Queue.Dequeue<true>,
  bound: Duration.Duration | undefined
) =>
  bound === undefined
    ? Queue.take(heard).pipe(Effect.asVoid)
    : Queue.take(heard).pipe(
        Effect.timeoutOrElse({
          duration: bound,
          orElse: () => Effect.succeed(true),
        }),
        Effect.asVoid
      );

const readCommittedUnlessUnchanged = (
  store: Records["Service"],
  sealId: SealId,
  last: Option.Option<typeof SeenSchema.Type>
) =>
  Effect.gen(function* readCommitted() {
    const probedVersion = yield* store
      .version(sealId)
      .pipe(Effect.orElseSucceed(Function.constUndefined));

    if (
      Option.isSome(last) &&
      probedVersion !== undefined &&
      sameVersion(probedVersion, last.value.version)
    ) {
      return [last.value.seal, last] as const;
    }

    const { seal, version } = yield* store.open(sealId);

    return [seal, Option.some(SeenSchema.make({ seal, version }))] as const;
  });

const elsewhere = (
  store: Records["Service"],
  claims: WriterClaims["Service"],
  bulletin: ChangeBulletin["Service"],
  hasLocal: ReviewViews["hasLocal"],
  sealId: SealId,
  holder: ClaimHolder
) =>
  Stream.unwrap(
    Effect.gen(function* subscribed() {
      const key = reviewClaim(sealId);
      const heard = yield* Queue.sliding<true>(1);

      const unsubscribe = yield* bulletin.subscribe(key, () => {
        Queue.offerUnsafe(heard, true);
      });

      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      return Stream.unfold(
        Option.none<typeof SeenSchema.Type>(),
        Effect.fnUntraced(function* look(last) {
          if (Option.isSome(last)) {
            const bound = yield* nextBoundary(last.value.seal);
            yield* announcedOr(heard, bound);

            const still = yield* claims.holderOf(key);

            if (still?.holder !== holder.holder || (yield* hasLocal(sealId))) {
              return;
            }
          }

          return yield* readCommittedUnlessUnchanged(store, sealId, last);
        })
      );
    })
  );

type ObserveError = Stream.Error<ReturnType<typeof elsewhere>> | MailroomError;

const forwardSealsOrFail =
  (sink: Queue.Queue<Seal, ObserveError | Cause.Done>) =>
  (seals: Stream.Stream<Seal, ObserveError>) =>
    seals.pipe(
      Stream.takeUntil((seal) => seal.reportedAt !== undefined),
      Stream.runFoldEffect(
        () => false,
        (_, seal) =>
          Queue.offer(sink, seal).pipe(Effect.as(seal.reportedAt !== undefined))
      ),
      Effect.map((reported) =>
        reported ? ("over" as const) : ("moved" as const)
      ),
      Effect.catchCause((cause) =>
        Queue.failCause(sink, cause).pipe(Effect.as("over" as const))
      )
    );

const waitForAnnouncement = (
  bulletin: ChangeBulletin["Service"],
  key: ClaimKey
) =>
  Effect.gen(function* announced() {
    const heard = yield* Queue.sliding<true>(1);

    const unsubscribe = yield* bulletin.subscribe(key, () => {
      Queue.offerUnsafe(heard, true);
    });

    yield* Queue.take(heard).pipe(Effect.ensuring(Effect.sync(unsubscribe)));
  });

const followObservation = (
  store: Records["Service"],
  claims: WriterClaims["Service"],
  bulletin: ChangeBulletin["Service"],
  reading: ReturnType<typeof reviewReading>,
  views: ReviewViews,
  sealId: SealId
) =>
  Effect.gen(function* observing() {
    const key = reviewClaim(sealId);
    const sink = yield* Queue.unbounded<Seal, ObserveError | Cause.Done>();
    const send = forwardSealsOrFail(sink);

    const following = observerDeskOf(
      Effect.gen(function* locate() {
        if (yield* views.hasLocal(sealId)) {
          return LocatedSchema.cases.Local.make({});
        }

        const held = yield* claims.holderOf(key);

        return held === undefined
          ? LocatedSchema.cases.Unheld.make({})
          : LocatedSchema.cases.Remote.make({ holder: held });
      }),
      Effect.suspend(() =>
        views
          .localSeals(sealId)
          .pipe(
            Effect.flatMap((local) =>
              local === undefined
                ? Effect.succeed("moved" as const)
                : send(local)
            )
          )
      ),
      (holder) =>
        send(
          elsewhere(store, claims, bulletin, views.hasLocal, sealId, holder)
        ),
      Effect.gen(function* adopting() {
        if ((yield* claims.holderOf(key)) !== undefined) {
          return "moved" as const;
        }

        reading.add(sealId);

        const unmark = Effect.sync(() => reading.delete(sealId));

        return yield* send(views.adoptedSeals(sealId, unmark));
      }),
      waitForAnnouncement(bulletin, key),
      Queue.end(sink).pipe(Effect.asVoid)
    );

    yield* createEffectActor(observerMachine).pipe(
      Effect.provideService(ObserverDesk, following)
    );

    return Stream.fromQueue(sink);
  });

const reviewObservation = (
  store: Records["Service"],
  claims: WriterClaims["Service"],
  bulletin: ChangeBulletin["Service"],
  reading: ReturnType<typeof reviewReading>,
  views: ReviewViews,
  states: ReviewObservation["Service"]["states"]
) => ({
  observe: (sealId: SealId) =>
    Stream.unwrap(
      followObservation(store, claims, bulletin, reading, views, sealId)
    ).pipe(
      Stream.mapEffect((seal) =>
        budget(seal.window).pipe(
          Effect.map(({ phase }) => ObservedSchema.make({ phase, seal }))
        )
      ),
      Stream.changesWith(
        (a, b) => a.seal === b.seal && samePhase(a.phase, b.phase)
      ),
      Stream.takeUntil((seen) => seen.seal.reportedAt !== undefined)
    ),
  states,
});

const sealsOf = <E>(
  stream: Stream.Stream<SnapshotFrom<typeof reviewMachine>, E>
) =>
  stream.pipe(
    Stream.map(committedSeal),
    Stream.filter(Predicate.isNotUndefined)
  );

export const observeReviewWriter = (
  store: Records["Service"],
  claims: WriterClaims["Service"],
  bulletin: ChangeBulletin["Service"],
  reading: ReturnType<typeof reviewReading>,
  office: Parameters<typeof reviewWriterViews>[0],
  { running, states }: ReturnType<typeof reviewWriterViews>
) =>
  reviewObservation(
    store,
    claims,
    bulletin,
    reading,
    {
      adoptedSeals: (id, unmark) =>
        sealsOf(
          office.observe(id).pipe(
            Stream.tap(() => unmark),
            Stream.ensuring(unmark)
          )
        ),
      hasLocal: (id) => running(id).pipe(Effect.map(Predicate.isNotUndefined)),
      localSeals: (id) =>
        running(id).pipe(
          Effect.map((actor) =>
            actor === undefined ? undefined : sealsOf(snapshots(actor))
          )
        ),
    },
    states
  );
