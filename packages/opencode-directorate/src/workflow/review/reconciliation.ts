import { Effect, Function, Option } from "effect";

import { orWarn, warnUnlessInterrupted } from "../../platform/error.ts";
import {
  GitCommands,
  Host,
  IO_CONCURRENCY,
  MailroomClosed,
  reviewClaim,
} from "../../platform/platform.ts";
import type {
  Mailroom,
  MailroomError,
  SessionHints,
  WriterCarryover,
} from "../../platform/platform.ts";
import { RecordDiscovery, ReportPublication } from "../../records/records.ts";
import type { Records } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type { ReviewReconciliation } from "../../seal/seal.ts";

export const reviewHome = Effect.gen(function* findReviewHome() {
  const host = yield* Host;
  const git = yield* GitCommands;

  const myRepo = yield* Effect.cached(
    Effect.suspend(() =>
      git
        .rootOption(host.location.directory)
        .pipe(
          Effect.map(Option.getOrUndefined),
          orWarn(
            `cannot find the repository of ${host.location.directory}; this instance recovers only its own reviews`
          )
        )
    )
  );

  const isHome = Effect.gen(function* isHome() {
    const repo = yield* myRepo;

    return (seal: Seal) =>
      seal.host === host.location.directory ||
      (repo !== undefined && seal.repo === repo);
  });

  return { isHome };
});

export const reviewDiscovery = (
  isHome: Effect.Success<typeof reviewHome>["isHome"],
  store: Records["Service"]
) =>
  Effect.gen(function* discoverReviews() {
    const discovery = yield* RecordDiscovery;
    const publication = yield* ReportPublication;
    const home = isHome.pipe(Effect.flatMap(discovery.openSeals));

    const owed = Effect.gen(function* owed() {
      const mine = yield* isHome;

      const seals = yield* Effect.forEach(
        yield* publication.owedEpilogues,
        store.find,
        {
          concurrency: IO_CONCURRENCY,
        }
      );

      return seals.filter(
        (seal): seal is Seal =>
          seal !== undefined && seal.reportedAt !== undefined && mine(seal)
      );
    });

    return { home, owed };
  });

type ReviewDiscovery = Effect.Success<ReturnType<typeof reviewDiscovery>>;

type ReachError =
  | MailroomError
  | Effect.Error<ReturnType<Records["Service"]["open"]>>;

export const reviewNotices = (
  mailroom: Mailroom["Service"],
  carryover: WriterCarryover["Service"],
  direct: (id: SealId) => Effect.Effect<boolean>,
  tell: (id: SealId) => Effect.Effect<void, ReachError>
) => {
  const told = (sealId: SealId) =>
    mailroom.detach(
      tell(sealId).pipe(
        Effect.catchTag("MailroomClosed", () => Effect.void),
        warnUnlessInterrupted(`could not reconcile review ${sealId}`)
      )
    );

  const reconcile = (sealId: SealId) =>
    direct(sealId).pipe(
      Effect.flatMap((heard) =>
        heard
          ? Effect.void
          : carryover
              .oweReconcile(reviewClaim(sealId))
              .pipe(Effect.andThen(told(sealId)))
      ),
      Effect.asVoid
    );

  return { reconcile };
};

export const bootReviews = (
  home: ReviewDiscovery["home"],
  owed: ReviewDiscovery["owed"],
  hints: SessionHints["Service"],
  adopt: (sealId: SealId) => Effect.Effect<void, ReachError>
) =>
  Effect.all([home, owed]).pipe(
    Effect.tap(([open]) =>
      Effect.forEach(
        open.flatMap((seal) =>
          [
            seal.ownerSession,
            ...seal.children.map((child) => child.session),
          ].flatMap((session) => (session ? [[session, seal.id] as const] : []))
        ),
        ([session, sealId]) => hints.rehintSeal(session, sealId),
        { discard: true }
      )
    ),
    Effect.map(([open, reported]) => [...open, ...reported]),
    Effect.flatMap((seals) =>
      Effect.forEach(
        seals,
        (seal) =>
          adopt(seal.id).pipe(
            Effect.as(false),
            Effect.catchTag("MailroomClosed", () => Effect.succeed(true)),
            warnUnlessInterrupted(`could not adopt review ${seal.id}`),
            Effect.map((refused) => refused === true)
          ),
        { concurrency: IO_CONCURRENCY }
      )
    ),
    Effect.flatMap((refused) =>
      refused.some(Function.identity)
        ? Effect.fail(new MailroomClosed({ key: "this Location's reviews" }))
        : Effect.void
    ),
    Effect.withSpan("Review.boot")
  );

export const reconcileGap = Effect.fn("Review.gap")(function* gap(
  keys: Effect.Effect<SealId[]>,
  home: ReviewDiscovery["home"],
  reconcile: ReviewReconciliation["Service"]["reconcile"]
) {
  const reviews = yield* keys;

  const ids = new Set([...reviews, ...(yield* home).map((seal) => seal.id)]);

  yield* Effect.forEach(ids, reconcile, {
    concurrency: IO_CONCURRENCY,
    discard: true,
  });
});
