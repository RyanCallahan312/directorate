import { Context, Deferred, Effect, Layer, Stream } from "effect";

import {
  LaunchOrigins,
  PrepSessions,
  ReviewObservation,
} from "#dispatch/dispatch.ts";
import {
  ChangeBulletin,
  Mailroom,
  RequestIdSchema,
  SessionHints,
  WriterClaims,
} from "#platform/platform.ts";
import {
  ActiveSeal,
  RecordCommit,
  RecordCreation,
  RecordSettlement,
} from "#records/records.ts";
import { reviewActiveSeal } from "#review/active-seal.ts";
import {
  pendingCaptures,
  ReviewCapture,
  reviewCapture,
} from "#review/capture.ts";
import { reviewMutation, reviewReads } from "#review/door-access.ts";
import {
  postReviewCommand,
  reviewCancellation,
  ReviewDesk,
  reviewDesk,
  reviewDoorWork,
  ReviewJobs,
  reviewJobs,
  submitReviewCommand,
  submitTypedReviewCommand,
} from "#review/door.ts";
import { ReviewFiling } from "#review/effect/file.ts";
import { reviewFilingChannels } from "#review/filing-channels.ts";
import { reviewLaunches } from "#review/launches.ts";
import { committedSeal, writerPresent } from "#review/machine/selectors.ts";
import { observeReviewWriter } from "#review/observation.ts";
import {
  reviewSessionMarkers,
  reviewSessionRouting,
  SessionMarkers,
} from "#review/session-ports.ts";
import {
  reviewSettingsLine,
  SettingsLine,
  settingsLineChannel,
} from "#review/settings-line.ts";
import {
  hydrateReview,
  registerReviewOffice,
  reviewWriterViews,
} from "#review/writer-office.ts";
import type { ReviewPorts } from "#review/writer-office.ts";
import type { SealId } from "#seal/seal-id.ts";
import {
  HookSessionRouting,
  ReviewDoor,
  SessionRouting,
  sessionsBase,
} from "#seal/seal.ts";

const localReviewRequests = (epoch: Mailroom["Service"]["epoch"]) => {
  let asked = 0;

  return function nextRequest(kind: string) {
    asked += 1;

    return RequestIdSchema.make(`${epoch}:${kind}:${asked}`);
  };
};

const make = Effect.gen(function* reviewActivation() {
  const base = yield* sessionsBase;

  const opening = yield* Effect.context<RecordCreation | RecordCommit>().pipe(
    Effect.map(Context.pick(RecordCreation, RecordCommit))
  );

  const settlement = yield* RecordSettlement;
  const mailroom = yield* Mailroom;
  const claims = yield* WriterClaims;
  const hints = yield* SessionHints;
  const bulletin = yield* ChangeBulletin;
  const markers = yield* reviewSessionMarkers(base);
  const nextRequest = localReviewRequests(mailroom.epoch);
  const ready = yield* Deferred.make<Context.Context<ReviewPorts>>();
  const jobs = reviewJobs();
  const cancels = reviewCancellation();
  const captures = pendingCaptures();
  const doors = yield* mailroom.channel<true, never>();
  const lines = yield* settingsLineChannel(mailroom);
  const doorWork = reviewDoorWork(base);
  const prep = yield* PrepSessions;

  const filing = yield* reviewFilingChannels(mailroom, cancels, doorWork);

  const office = yield* registerReviewOffice(
    base.store,
    hydrateReview(ready, base.store, captures.take, bulletin)
  ).pipe(
    Effect.provideService(ReviewDesk, reviewDesk(cancels, lines.answer)),
    Effect.provideService(ReviewJobs, jobs),
    Effect.provideService(ReviewFiling, filing.filing)
  );

  const command = submitReviewCommand(office, doors, jobs, cancels);
  const local = (id: SealId) => office.peekWith(id, committedSeal);
  const views = reviewWriterViews(office);
  const { routing, hookRouting } = reviewSessionRouting(base, hints, local);

  const ports = Context.make(ReviewDoor, {
    mutate: reviewMutation(base, command),
    post: postReviewCommand(office, doors, jobs, cancels, doorWork),
    ...reviewReads(base, local),
    ...filing.submit(submitTypedReviewCommand(office, cancels)),
  }).pipe(
    Context.add(
      ReviewObservation,
      observeReviewWriter(base.store, bulletin, views)
    ),
    Context.add(
      LaunchOrigins,
      reviewLaunches(
        office.keys,
        office.actor,
        claims,
        hints,
        base.store,
        nextRequest
      )
    ),
    Context.add(SessionRouting, routing),
    Context.add(SessionMarkers, markers),
    Context.add(PrepSessions, prep)
  );

  yield* Deferred.succeed(ready, ports);

  return ports.pipe(
    Context.add(HookSessionRouting, hookRouting),
    Context.add(
      ActiveSeal,
      reviewActiveSeal(base, claims, settlement, command, (id) =>
        office.peekWith(id, writerPresent)
      )
    ),
    Context.add(
      ReviewCapture,
      reviewCapture(opening, jobs, cancels, captures, nextRequest, (id) =>
        Stream.runDrain(office.observe(id))
      )
    ),
    Context.add(
      SettingsLine,
      reviewSettingsLine(lines, nextRequest, views.running, (id, requestId) =>
        office.direct(id, { requestId, type: "GET_SETTINGS_LINE" })
      )
    )
  );
});

export const reviewLayer = Layer.effectContext(make);
