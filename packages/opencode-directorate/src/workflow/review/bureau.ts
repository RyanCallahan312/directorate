import { Context, Deferred, Effect, Layer, Stream } from "effect";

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
import { reviewCancellation } from "./cancellation-latches.ts";
import { pendingCaptures } from "./capture-requests.ts";
import { ReviewCapture, reviewCapture } from "./capture.ts";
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
import { ReviewDoorRefresh, reviewFilingChannels } from "./filing-channels.ts";
import { reviewLaunches } from "./launches.ts";
import {
  committedSeal as selectCommittedSeal,
  writerPresent,
} from "./machine/selectors.ts";
import { observeReviewWriter } from "./observation.ts";
import { reviewReading } from "./observer/reading.ts";
import {
  bootReviews,
  reconcileGap,
  reviewDiscovery,
  reviewHome,
  reviewNotices,
} from "./reconciliation.ts";
import { reviewSessionMarkers, reviewSessionRouting } from "./session-ports.ts";
import {
  reviewSettingsLine,
  SettingsLine,
  settingsLineChannel,
} from "./settings-line.ts";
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

const registerWriter =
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
    register: registerWriter(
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

const reviewPorts = (
  base: Effect.Success<typeof sessionsBase>,
  hints: SessionHints["Service"],
  office: Writer,
  commands: ReturnType<
    Effect.Success<ReturnType<typeof reviewCommandDesk>>["commands"]
  >,
  observation: ReviewObservation["Service"],
  reconciliation: ReviewReconciliation["Service"],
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
    Context.add(ReviewReconciliation, reconciliation),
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
  ready: Deferred.Deferred<Context.Context<ReviewPorts>>,
  isHome: ReviewReconciliation["Service"]["isHome"],
  hydrate: ReviewReconciliation["Service"]["hydrateReview"]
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

  const reconciliation = ReviewReconciliation.of({
    hydrateReview: hydrate,
    isHome,
    reconcile,
  });

  const ports = reviewPorts(
    base,
    hints,
    office,
    commands,
    observation,
    reconciliation,
    launches,
    markers
  );

  yield* Deferred.succeed(ready, ports);

  return { activeSeal, ports, reconcile };
});

const make = Effect.fnUntraced(function* reviewActivation(
  armedOnBuild: boolean
) {
  const base = yield* sessionsBase;
  const mailroom = yield* Mailroom;
  const claims = yield* WriterClaims;
  const hints = yield* SessionHints;
  const carryover = yield* WriterCarryover;
  const bulletin = yield* ChangeBulletin;
  const { isHome } = yield* reviewHome;
  const arming = yield* reviewArming(armedOnBuild);
  const markers = yield* reviewSessionMarkers(base);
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
    ready,
    isHome,
    views.hydrateReview
  );

  const { home, owed } = yield* reviewDiscovery(isHome, base.store);

  const bootOpen = bootReviews(home, owed, hints, views.hydrateReview);
  const capture = desk.capture(nextRequest, office);
  const gap = reconcileGap(office.keys, home, reconcile);
  const settingsLine = desk.settings(office, nextRequest, views);

  return {
    ports: ports.pipe(
      Context.add(ActiveSeal, activeSeal),
      Context.add(ReviewCapture, capture),
      Context.add(ReviewDoorRefresh, { refresh: commands.refresh }),
      Context.add(SettingsLine, settingsLine),
      Context.add(ReviewLoadTime, arming)
    ),
    startup: { bootOpen, gap },
  };
});

export class ReviewStartup extends Context.Service<
  ReviewStartup,
  Effect.Success<ReturnType<typeof make>>["startup"]
>()("directorate/ReviewStartup") {}

const layerOf = (armedOnBuild: boolean) =>
  Layer.effectContext(
    Effect.map(make(armedOnBuild), ({ ports, startup }) =>
      Context.add(ports, ReviewStartup, startup)
    )
  );

export const armedReviewLayer = layerOf(true);

export const reviewLayer = layerOf(false);
