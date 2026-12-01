import { snapshots } from "@xstate/effect";
import { Context, Deferred, Effect, Layer, Predicate, Stream } from "effect";
import type { SnapshotFrom } from "xstate";

import {
  ChangeBulletin,
  Mailroom,
  RequestIdSchema,
  SessionHints,
  WriterCarryover,
  WriterClaims,
} from "../../platform/platform.ts";
import { ActiveSeal, RecordWrites } from "../../records/records.ts";
import {
  LaunchOrigins,
  ReviewDoor,
  ReviewObservation,
  ReviewReconciliation,
  SessionMarkers,
  SessionRouting,
  sessionsBase,
} from "../../seal/seal.ts";
import { reviewActiveSeal } from "./active-seal.ts";
import type { reviewMachine } from "./actor.ts";
import { reviewCancellation } from "./cancellation-latches.ts";
import { pendingCaptures } from "./capture-requests.ts";
import { reviewCapture } from "./capture.ts";
import { ReviewDesk } from "./desk.ts";
import { reviewMutation, reviewReads } from "./door-access.ts";
import { ReviewJobs, reviewJobs } from "./door-jobs.ts";
import {
  postReviewCommand,
  reviewDoorWork,
  reviewJob,
  submitReviewCommand,
  submitTypedReviewCommand,
} from "./door.ts";
import { ReviewLoadTime, reviewArming } from "./effect/arming.ts";
import { ReviewFiling } from "./effect/file.ts";
import { ReviewRefresh } from "./effect/refresh.ts";
import { reviewFilingChannels } from "./filing-channels.ts";
import { reviewLaunches } from "./launches.ts";
import {
  committedSeal as selectCommittedSeal,
  writerPresent,
} from "./machine/selectors.ts";
import { reviewObservation } from "./observation.ts";
import { reviewReading } from "./observer/reading.ts";
import {
  bootReviews,
  reconcileGap,
  reviewDiscovery,
  reviewHome,
  reviewNotices,
} from "./reconciliation.ts";
import { reviewSessionMarkers, reviewSessionRouting } from "./session-ports.ts";
import { reviewSettingsLine, settingsLineChannel } from "./settings-line.ts";
import {
  hydrateReview,
  recoveryHolderIds,
  registerReviewOffice,
  reviewWriterViews,
} from "./writer-office.ts";
import type { ReviewPorts } from "./writer-office.ts";

const localReviewRequests = (epoch: Mailroom["Service"]["epoch"]) => {
  let asked = 0;

  return function nextRequest(kind: string) {
    asked += 1;

    return RequestIdSchema.make(`${epoch}:${kind}:${asked}`);
  };
};

type Writer = Effect.Success<ReturnType<typeof registerReviewOffice>>;

const registerBureauWriter =
  (
    store: Effect.Success<typeof sessionsBase>["store"],
    arming: Effect.Success<ReturnType<typeof reviewArming>>,
    captures: ReturnType<typeof pendingCaptures>,
    reading: ReturnType<typeof reviewReading>,
    nextRecoveryHolder: ReturnType<typeof recoveryHolderIds>,
    providers: Context.Context<
      ReviewDesk | ReviewJobs | ReviewLoadTime | ReviewFiling | ReviewRefresh
    >
  ) =>
  (
    ready: Deferred.Deferred<Context.Context<ReviewPorts>>,
    carryover: WriterCarryover["Service"],
    bulletin: ChangeBulletin["Service"]
  ) =>
    registerReviewOffice(
      store,
      hydrateReview(
        ready,
        store,
        arming,
        captures.take,
        reading.delete,
        nextRecoveryHolder,
        carryover,
        bulletin
      )
    ).pipe(Effect.provideContext(providers));

const writerSettings =
  (lines: Effect.Success<ReturnType<typeof settingsLineChannel>>) =>
  (
    office: Writer,
    nextRequest: ReturnType<typeof localReviewRequests>,
    { running }: ReturnType<typeof reviewWriterViews>
  ) =>
    reviewSettingsLine(lines, nextRequest, running, (id, requestId) =>
      office.direct(id, { requestId, type: "GET_SETTINGS_LINE" })
    );

const deskProviders = (
  desk: ReviewDesk["Service"],
  jobs: ReviewJobs["Service"],
  arming: ReviewLoadTime["Service"],
  filing: Effect.Success<ReturnType<typeof reviewFilingChannels>>
) =>
  Context.make(ReviewDesk, desk).pipe(
    Context.add(ReviewJobs, jobs),
    Context.add(ReviewLoadTime, arming),
    Context.add(ReviewFiling, filing.filing),
    Context.add(ReviewRefresh, filing.refreshing)
  );

const reviewCommandDesk = Effect.fnUntraced(function* reviewCommandDesk(
  base: Effect.Success<typeof sessionsBase>,
  mailroom: Mailroom["Service"],
  arming: Effect.Success<ReturnType<typeof reviewArming>>
) {
  const jobs = reviewJobs();
  const cancels = reviewCancellation();
  const captures = pendingCaptures();
  const reading = reviewReading();
  const doors = yield* mailroom.channel<true, never>();
  const lines = yield* settingsLineChannel(mailroom);

  const jobOf = reviewJob(base.store);
  const doorWork = reviewDoorWork(base);

  const filing = yield* reviewFilingChannels(
    mailroom,
    base.store,
    arming.armed,
    cancels,
    jobOf,
    doorWork
  );

  const desk = ReviewDesk.of({
    cancel: cancels.trip,
    file: filing.filing.file,
    line: lines.answer,
    loadedAt: arming.loadedAt,
    refresh: filing.refreshing.refresh,
    take: jobs.take,
  });

  return {
    capture: (
      nextRequest: ReturnType<typeof localReviewRequests>,
      office: Writer
    ) =>
      reviewCapture(
        base.store,
        desk,
        jobs,
        cancels,
        captures,
        nextRequest,
        (id) => Stream.runDrain(office.observe(id))
      ),
    commands: (office: Writer) => ({
      command: submitReviewCommand(office, doors, jobs, cancels, jobOf),
      post: postReviewCommand(office, doors, jobs, cancels, jobOf, doorWork),
      ...filing.submit(submitTypedReviewCommand(office, cancels)),
    }),
    reading,
    register: registerBureauWriter(
      base.store,
      arming,
      captures,
      reading,
      recoveryHolderIds(mailroom.epoch),
      deskProviders(desk, jobs, arming, filing)
    ),
    settings: writerSettings(lines),
  };
});

const sealsOf = <E>(
  stream: Stream.Stream<SnapshotFrom<typeof reviewMachine>, E>
) =>
  stream.pipe(
    Stream.map(selectCommittedSeal),
    Stream.filter(Predicate.isNotUndefined)
  );

const observeReviewWriter = (
  store: Effect.Success<typeof sessionsBase>["store"],
  claims: WriterClaims["Service"],
  bulletin: ChangeBulletin["Service"],
  reading: ReturnType<typeof reviewReading>,
  office: Writer,
  { running }: ReturnType<typeof reviewWriterViews>
) =>
  reviewObservation(store, claims, bulletin, reading, {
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
  });

const reviewPorts = (
  base: Effect.Success<typeof sessionsBase>,
  hints: SessionHints["Service"],
  office: Writer,
  commands: ReturnType<
    Effect.Success<ReturnType<typeof reviewCommandDesk>>["commands"]
  >,
  observation: ReviewObservation["Service"],
  reconcile: ReviewReconciliation["Service"]["reconcile"],
  launches: LaunchOrigins["Service"],
  markers: SessionMarkers["Service"]
) => {
  const local = (id: Parameters<ReviewDoor["Service"]["sealFor"]>[1]) =>
    office.peekWith(id, selectCommittedSeal);

  return Context.make(ReviewDoor, {
    autoReport: commands.autoReport,
    mutate: reviewMutation(base, commands.command),
    post: commands.post,
    ...reviewReads(base, local),
    report: commands.report,
  }).pipe(
    Context.add(ReviewObservation, observation),
    Context.add(ReviewReconciliation, { reconcile }),
    Context.add(LaunchOrigins, launches),
    Context.add(SessionRouting, reviewSessionRouting(base, hints, local)),
    Context.add(SessionMarkers, markers)
  );
};

const publishReviewPorts = Effect.fnUntraced(function* publishReviewPorts(
  base: Effect.Success<typeof sessionsBase>,
  mailroom: Mailroom["Service"],
  claims: WriterClaims["Service"],
  hints: SessionHints["Service"],
  carryover: WriterCarryover["Service"],
  office: Writer,
  commands: ReturnType<
    Effect.Success<ReturnType<typeof reviewCommandDesk>>["commands"]
  >,
  observation: ReviewObservation["Service"],
  markers: SessionMarkers["Service"],
  nextRequest: ReturnType<typeof localReviewRequests>,
  ready: Deferred.Deferred<Context.Context<ReviewPorts>>
) {
  const recordWrites = yield* RecordWrites;

  const activeSeal = reviewActiveSeal(
    base,
    claims,
    recordWrites,
    commands.command,
    (id) => office.peekWith(id, writerPresent)
  );

  const { reconcile } = reviewNotices(
    mailroom,
    carryover,
    (id) => office.direct(id, { type: "RECONCILE" }),
    (id) => office.tell(id, { type: "RECONCILE" })
  );

  const launches = reviewLaunches(
    office.keys,
    office.actor,
    claims,
    carryover,
    base.store,
    nextRequest
  );

  const ports = reviewPorts(
    base,
    hints,
    office,
    commands,
    observation,
    reconcile,
    launches,
    markers
  );

  yield* Deferred.succeed(ready, ports);

  return { activeSeal, ports, reconcile };
});

const make = Effect.fnUntraced(function* bureau(armedOnBuild: boolean) {
  const base = yield* sessionsBase;
  const mailroom = yield* Mailroom;
  const claims = yield* WriterClaims;
  const hints = yield* SessionHints;
  const carryover = yield* WriterCarryover;
  const bulletin = yield* ChangeBulletin;
  const { isHome } = yield* reviewHome;
  const arming = yield* reviewArming(armedOnBuild);
  const { clearWith, markers } = yield* reviewSessionMarkers(base);
  const desk = yield* reviewCommandDesk(base, mailroom, arming);
  const ready = yield* Deferred.make<Context.Context<ReviewPorts>>();
  const nextRequest = localReviewRequests(mailroom.epoch);

  const office = yield* desk.register(ready, carryover, bulletin);

  const commands = desk.commands(office);
  const views = reviewWriterViews(office);

  const observation = observeReviewWriter(
    base.store,
    claims,
    bulletin,
    desk.reading,
    office,
    views
  );

  const { activeSeal, ports, reconcile } = yield* publishReviewPorts(
    base,
    mailroom,
    claims,
    hints,
    carryover,
    office,
    commands,
    observation,
    markers,
    nextRequest,
    ready
  );

  const { home, owed } = yield* reviewDiscovery(isHome, base.store);

  return {
    activeSeal,
    ports,
    reviewBureau: {
      adopt: views.adopt,
      arm: arming.arm,
      armed: arming.armed,
      boot: bootReviews(home, owed, hints, views.adopt),
      capture: desk.capture(nextRequest, office),
      gap: reconcileGap(office.keys, home, reconcile),
      markers: { clearWith, moveBinding: base.moveBinding },
      mine: isHome,
      refresh: commands.refresh,
      settingsLine: desk.settings(office, nextRequest, views),
      states: views.states,
    },
  };
});

export class ReviewBureau extends Context.Service<
  ReviewBureau,
  Effect.Success<ReturnType<typeof make>>["reviewBureau"]
>()("directorate/ReviewBureau") {}

const layerOf = (armedOnBuild: boolean) =>
  Layer.effectContext(
    Effect.map(make(armedOnBuild), ({ activeSeal, ports, reviewBureau }) =>
      ports.pipe(
        Context.add(ActiveSeal, activeSeal),
        Context.add(ReviewBureau, reviewBureau)
      )
    )
  );

export const armedBureauLayer = layerOf(true);

export const bureauLayer = layerOf(false);
