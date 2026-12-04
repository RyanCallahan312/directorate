import { afterAll, afterEach, test } from "bun:test";
// The Station's boot adopts this Location's open reviews; one the activation refused (it stands down, its server having
// lost the lease) is no adoption at all: the boot fails, and the Station runs it again, instead of reporting ready with
// nothing adopted.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Plugin } from "@opencode/plugin/effect";
import {
  Cause,
  ConfigProvider,
  DateTime,
  Effect,
  Exit,
  Layer,
  Option,
} from "effect";
import { TestClock } from "effect/testing";

import { platformLayer } from "../../src/composition.ts";
import { ActivationIdSchema } from "../../src/platform/activation-id.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { Host, Mailroom, reviewClaim } from "../../src/platform/platform.ts";
import { Records } from "../../src/records/records.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { ReviewReconciliation } from "../../src/seal/seal.ts";
import {
  reviewLayer,
  ReviewStartup,
} from "../../src/workflow/review/bureau.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { processClaims } from "../process-claims.ts";
import { wallSleep } from "../wall-sleep.ts";

afterEach(verifyLogs);

const stateDir = mkdtempSync(path.join(tmpdir(), "directorate-boot-"));
const home = mkdtempSync(path.join(tmpdir(), "directorate-boot-home-"));

afterAll(() => {
  rmSync(stateDir, { force: true, recursive: true });
  rmSync(home, { force: true, recursive: true });
});

const LEAD = SessionIdSchema.make("ses_boot-lead");
const T0 = DateTime.makeUnsafe("2026-09-09T09:00:00.000Z");

/** The host as far as adopting a review reaches it: its Location. */
const host = () =>
  // SAFETY: adopting a review with no runs reaches only the host's Location.
  Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: home },
  });

const activation = () =>
  reviewLayer.pipe(
    Layer.provideMerge(Layer.succeed(Host, host())),
    Layer.provideMerge(platformLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
      )
    )
  );

test("a boot whose adoptions the standing-down activation refused fails, and adopts once the activation takes commands again", () =>
  runPromise(
    Effect.gen(function* boot() {
      const startup = yield* ReviewStartup;
      const mailroom = yield* Mailroom;
      const store = yield* Records;
      const claims = yield* processClaims;
      const id = SealIdSchema.make("directorate-20260909090000-b00700");

      yield* store.create(
        id,
        store.saveBoth(
          bareSeal({
            budgetMinutes: 60,
            createdAt: T0,
            deadline: DateTime.add(T0, { minutes: 60 }),
            host: home,
            id,
            ownerSession: LEAD,
          }),
          emptyLedger
        )
      );

      yield* mailroom.suspend;

      const refused = yield* Effect.exit(startup.bootOpen);

      assert.ok(Exit.isFailure(refused), "the boot failed");
      assert.equal(
        Option.getOrUndefined(Cause.findErrorOption(refused.cause))?._tag,
        "MailroomClosed",
        "refused by the standing-down activation"
      );

      assert.equal(yield* claims.holderOf(reviewClaim(id)), undefined);

      yield* mailroom.resume;
      yield* startup.bootOpen;
      assert.equal(
        (yield* claims.holderOf(reviewClaim(id)))?.epoch,
        mailroom.epoch,
        "adopted once the activation took commands again"
      );
    }).pipe(Effect.provide(activation()), Effect.scoped)
  ));

test("the gap marks every home review without waiting for one another activation holds and never hands over: that one is owed, and keeps its writer", () =>
  runPromise(
    Effect.gen(function* gap() {
      const recovery = yield* ReviewReconciliation;
      const startup = yield* ReviewStartup;
      const store = yield* Records;
      const claims = yield* processClaims;

      const ids = ["b00701", "b00702", "b00703"].map((tail) =>
        SealIdSchema.make(`directorate-20260909090000-${tail}`)
      );

      for (const id of ids) {
        yield* store.create(
          id,
          store.saveBoth(
            bareSeal({
              budgetMinutes: 60,
              createdAt: T0,
              deadline: DateTime.add(T0, { minutes: 60 }),
              host: home,
              id,
              ownerSession: LEAD,
            }),
            emptyLedger
          )
        );
      }

      const [here, there, wedged] = ids;

      assert.ok(here && there && wedged);
      yield* recovery.hydrateReview(here);
      yield* recovery.hydrateReview(there);

      // Another activation holds the third, and never hands it over.
      yield* claims.claim(
        reviewClaim(wedged),
        "wedged-holder",
        ActivationIdSchema.make("wedged-epoch"),
        () => Promise.withResolvers<undefined>().promise
      );

      // No time passes on the test clock: the gap waits for no review to come up. (The real-time bound is only for
      // failing: a gap that waits for the held review never ends here.)
      assert.equal(
        yield* Effect.raceFirst(
          startup.gap.pipe(Effect.as("done")),
          wallSleep(5000).pipe(Effect.as("waiting"))
        ),
        "done",
        "the gap waited for a review another activation holds"
      );

      assert.equal(
        yield* claims.takeReconcile(reviewClaim(wedged)),
        true,
        "the review it could not reach is owed a reconciliation"
      );
      assert.equal(
        (yield* claims.holderOf(reviewClaim(wedged)))?.holder,
        "wedged-holder",
        "and keeps its writer"
      );
      yield* claims.release(reviewClaim(wedged), "wedged-holder");
    }).pipe(
      Effect.provide(activation()),
      Effect.scoped,
      Effect.provide(TestClock.layer())
    )
  ));
