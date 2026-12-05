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

import { reviewClaim } from "../../platform/platform.ts";
import type { ChangeBulletin } from "../../platform/platform.ts";
import { currentEpochMillis } from "../../platform/stored.ts";
import { sameVersion, StoreVersion } from "../../records/records.ts";
import type { Records } from "../../records/records.ts";
import { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { ObservedSchema } from "../../seal/seal.ts";
import type { ReviewObservation } from "../../seal/seal.ts";
import { committedSeal } from "./machine/selectors.ts";
import {
  LocatedSchema,
  ObserverDesk,
  observerMachine,
} from "./observer/machine.ts";
import { budget, PhaseSchema } from "./window.ts";
import type { reviewWriterViews } from "./writer-office.ts";

const samePhase = Schema.toEquivalence(PhaseSchema);
const sameSeal = Schema.toEquivalence(Seal);

const SeenSchema = Schema.Struct({ seal: Seal, version: StoreVersion });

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
  bulletin: ChangeBulletin["Service"],
  hasLocal: Effect.Effect<boolean>,
  sealId: SealId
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
          }

          if (yield* hasLocal) {
            return;
          }

          return yield* readCommittedUnlessUnchanged(store, sealId, last);
        })
      );
    })
  );

type ObserveError = Stream.Error<ReturnType<typeof elsewhere>>;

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
      Effect.matchEffect({
        onFailure: (error) =>
          Queue.fail(sink, error).pipe(Effect.as("done" as const)),
        onSuccess: (reported) =>
          Effect.succeed(reported ? ("done" as const) : ("moved" as const)),
      })
    );

const followObservation = (
  store: Records["Service"],
  bulletin: ChangeBulletin["Service"],
  running: ReturnType<typeof reviewWriterViews>["running"],
  sealId: SealId
) =>
  Effect.gen(function* observing() {
    const sink = yield* Queue.unbounded<Seal, ObserveError | Cause.Done>();
    const send = forwardSealsOrFail(sink);
    const localWriter = running(sealId);
    const hasLocal = localWriter.pipe(Effect.map(Predicate.isNotUndefined));

    const following = ObserverDesk.of({
      end: Queue.end(sink).pipe(Effect.asVoid),
      local: Effect.gen(function* local() {
        const actor = yield* localWriter;

        return actor === undefined
          ? ("moved" as const)
          : yield* send(
              snapshots(actor).pipe(
                Stream.map(committedSeal),
                Stream.filter(Predicate.isNotUndefined)
              )
            );
      }),
      locate: Effect.gen(function* locate() {
        if (yield* hasLocal) {
          return LocatedSchema.cases.Local.make({});
        }

        const seal = yield* store.find(sealId);

        if (seal === undefined) {
          return LocatedSchema.cases.Done.make({});
        }

        if (seal.reportedAt !== undefined) {
          yield* Queue.offer(sink, seal);

          return LocatedSchema.cases.Done.make({});
        }

        return LocatedSchema.cases.Remote.make({});
      }),
      remote: send(elsewhere(store, bulletin, hasLocal, sealId)),
    });

    yield* createEffectActor(observerMachine).pipe(
      Effect.provideService(ObserverDesk, following)
    );

    return Stream.fromQueue(sink);
  });

export const observeReviewWriter = (
  store: Records["Service"],
  bulletin: ChangeBulletin["Service"],
  { running, states }: ReturnType<typeof reviewWriterViews>
): ReviewObservation["Service"] => ({
  observe: (sealId: SealId) =>
    Stream.unwrap(followObservation(store, bulletin, running, sealId)).pipe(
      Stream.mapEffect((seal) =>
        budget(seal.window).pipe(
          Effect.map(({ phase }) => ObservedSchema.make({ phase, seal }))
        )
      ),
      Stream.changesWith(
        (a, b) =>
          (a.seal === b.seal || sameSeal(a.seal, b.seal)) &&
          samePhase(a.phase, b.phase)
      ),
      Stream.takeUntil((seen) => seen.seal.reportedAt !== undefined)
    ),
  states,
});
